import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';import path from 'node:path';import os from 'node:os';import {spawnSync} from 'node:child_process';
const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
function source(name){const start=html.search(new RegExp('^(?:async )?function '+name+'\\(','m'));assert.ok(start>=0,name);const rest=html.slice(start),next=rest.slice(1).search(/\n(?:function |async function |const [A-Za-z]|let [A-Za-z]|\/\* =)/);return next<0?rest:rest.slice(0,next+1);}
function run(names,ctx){vm.createContext(ctx);vm.runInContext(names.map(source).join('\n'),ctx);return ctx;}
const esc=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
const plain=x=>JSON.parse(JSON.stringify(x));

test('map rectangle selection hits edges/containing polygons and excludes bounding-box false positives',()=>{
 const ctx=run(['agPolygonInRect'],{}),hit=(p,r)=>ctx.agPolygonInRect(p,r);
 assert.ok(hit([[0,0],[10,0],[10,10],[0,10]],{x1:2,y1:2,x2:4,y2:4}));
 assert.ok(hit([[-3,4],[9,4],[9,6],[-3,6]],{x1:0,y1:0,x2:5,y2:5}));
 assert.ok(hit([[0,0],[2,0],[2,2]],{x1:2,y1:0,x2:4,y2:1}));
 assert.ok(!hit([[0,0],[10,0],[0,10]],{x1:8,y1:8,x2:9,y2:9}));
 assert.ok(!hit([[0,0],[1,0],[0,1]],{x1:4,y1:4,x2:6,y2:6}));
});
test('automatic price ignores late responses and manual prices, falls back after leaving quantity tier',async()=>{
 const requests=[],party={value:'c'},ctx=run(['agApplyPrice'],{$:()=>party,api:()=>new Promise(resolve=>requests.push(resolve)),toast:()=>{},prodOf:()=>({id:'p',price:9}),specialPrice:()=>null,unitSalePrice:()=>null,rateOf:()=>1}),it={productId:'p',qty:20,unit:'个',price:9};let draws=0;
 const a=ctx.agApplyPrice('sales',it,()=>draws++);it.qty=30;const b=ctx.agApplyPrice('sales',it,()=>draws++);requests[1]({matched:true,price:7});await b;requests[0]({matched:true,price:8});await a;assert.equal(it.price,7);assert.equal(draws,1);
 it.qty=1;const c=ctx.agApplyPrice('sales',it,()=>draws++);requests[2]({matched:false});await c;assert.equal(it.price,9);assert.equal(it.agAutomaticPrice,null);
 const d=ctx.agApplyPrice('sales',it,()=>draws++);it.priceEdited=true;it.price=11;requests[3]({matched:true,price:5});await d;assert.equal(it.price,11);
 await ctx.agApplyPrice('sales',it,()=>draws++);assert.equal(requests.length,4);
});
test('automatic pricing discards a quote for a changed customer or unit',async()=>{
 let resolve;const party={value:'c'},ctx=run(['agApplyPrice'],{$:()=>party,api:()=>new Promise(r=>resolve=r),toast:()=>{}}),it={productId:'p',qty:1,unit:'kg',price:9};
 const p=ctx.agApplyPrice('sales',it,()=>assert.fail('stale draw'));party.value='other';resolve({matched:true,price:1});await p;assert.equal(it.price,9);
 party.value='c';const q=ctx.agApplyPrice('sales',it,()=>assert.fail('stale unit draw'));it.unit='吨';resolve({matched:true,price:1});await q;assert.equal(it.price,9);
});
test('actual paste handler transfers all three images to modal upload, respects single-cover input and preserves text paste',()=>{
 let listener,dispatched=0,prevented=0;const input={multiple:true,dispatchEvent:e=>{assert.equal(e.type,'change');dispatched++;}},modal={querySelector:()=>input};const ctx={document:{addEventListener:(_n,fn)=>listener=fn,querySelector:q=>q==='#mask.show #modal'?modal:null},DataTransfer:class{constructor(){this.files=[];this.items={add:f=>this.files.push(f)};}},Event:class{constructor(type){this.type=type;}},toast:()=>{}};vm.createContext(ctx);const a=html.indexOf("document.addEventListener('paste'");vm.runInContext(html.slice(a,html.indexOf('async function boot()',a)),ctx);
 const files=[1,2,3].map(i=>({kind:'file',type:'image/png',getAsFile:()=>({name:i+'.png'})})),event={clipboardData:{items:files},preventDefault:()=>prevented++};listener(event);assert.equal(input.files.length,3);assert.equal(prevented,1);input.multiple=false;listener(event);assert.equal(input.files.length,1);listener({clipboardData:{items:[]},preventDefault:()=>assert.fail()});assert.equal(dispatched,2);
});
test('actual attachment upload sends 3 images atomically, preserves auth and enforces six-file limit',async()=>{
 const nodes=new Map(),node=k=>{if(!nodes.has(k))nodes.set(k,{onchange:null});return nodes.get(k);},requests=[],files=[];let rendered='';
 const ctx=run(['agFiles'],{AG_DOCUMENTS:{sales:'销售订单'},$:node,$$:()=>[],api:async(method,url,b)=>{requests.push({method,url,b});if(method==='GET')return {canWrite:true,files:[...files]};files.push(...b.files.map((f,i)=>({id:String(i),name:f.name,size:100,mime:'image/png'})));return files;},openModal:body=>rendered=body,modalHead:x=>x,esc,crypto:{randomUUID:()=> 'test-id'},shrinkImage:async f=>'data:image/png;base64,'+f.name,toast:()=>{}});
 await ctx.agFiles('sales','s');assert.match(rendered,/capture="environment"/);assert.match(rendered,/multiple/);const e={target:{files:[{name:'a'},{name:'b'},{name:'c'}],value:'old'}};await node('#agFileInput').onchange(e);const upload=requests.find(r=>r.method==='POST');assert.equal(upload.b.files.length,3);assert.equal(e.target.value,'');assert.match(rendered,/放大浏览／打印/);
 await node('#agFileInput').onchange({target:{files:[1,2,3,4],value:''}});assert.equal(requests.filter(r=>r.method==='POST').length,1);
});
test('camera controls forward captured file to original uploader without losing handler or duplicating control',()=>{
 const uploads=[],added=[],input={dataset:{},multiple:true,hasAttribute:()=>false,closest:()=>({after:x=>added.push(x)}),dispatchEvent:()=>uploads.push(input.files)},modal={querySelectorAll:q=>q.startsWith('input')?[input]:[]},make=()=>({dataset:{},setAttribute(k,v){this[k]=v;},append(x){this.child=x;}});
 const ctx=run(['agImageInputs'],{$:()=>modal,document:{createElement:make},DataTransfer:class{constructor(){this.files=[];this.items={add:f=>this.files.push(f)};}},Event:class{}});ctx.agImageInputs();ctx.agImageInputs();assert.equal(added.length,1);const camera=added[0].child;assert.equal(camera.capture,'environment');camera.files=[{name:'相机.jpg'}];camera.onchange();assert.equal(uploads[0][0].name,'相机.jpg');assert.equal(camera.value,'');
});
test('image overlay zooms and prints without replacing the unsaved business modal',()=>{
 const map={},node=k=>map[k]||(map[k]={style:{}});let appended,removed=false,printed;
 const mask={style:{},innerHTML:'',querySelector:node,remove:()=>removed=true};const ctx=run(['agInlinePhoto'],{esc,document:{createElement:()=>mask,body:{append:x=>appended=x}},printFrame:(...args)=>printed=args});ctx.agInlinePhoto('data:image/png;base64,abc');assert.equal(appended,mask);node('[data-photo-zoom]').oninput({target:{value:'300'}});assert.equal(node('img').style.width,'300%');node('[data-photo-print]').onclick();assert.match(printed[1],/data:image\/png/);node('[data-photo-close]').onclick();assert.ok(removed);
});
test('approval settings default on for absent settings and save independent booleans',async()=>{
 let form,saved;const ctx=run(['agApprovalSettings'],{db:{settings:{}},formModal:o=>form=o,mutate:async(_m,_u,b)=>saved=b});ctx.agApprovalSettings();assert.deepEqual(plain(form.data),{farm:'1',grain:'1'});await form.onSubmit({farm:'1',grain:''});assert.deepEqual(plain(saved),{farm:true,grain:false});
});
test('contract source chooser suggests grain contract and keeps manually selected type when switching sources',()=>{
 let form;const nodes={'#mform':{insertAdjacentHTML(){}},'#mform [name=sourceKind]':{value:'sales'},'#mform [name=kind]':{value:'销售合同'},'#agContractSources':{},'#agContractCount':{}};
 const ctx=run(['agContractSourceForm'],{db:{sales:[{id:'s',no:'XS',status:'待发货'}],grainDocs:[{id:'g',no:'SL',farmerName:'农户',status:'待确认'}]},$:s=>nodes[s],$$:()=>[],agContractKindOptions:()=>['销售合同','粮食购销合同','通用合同'],formModal:o=>form=o,esc,partyName:()=> '客户',split:s=>s.split('|'),toast:()=>{}});ctx.agContractSourceForm(null,'create',[{kind:'grain',id:'g'}]);assert.equal(nodes['#mform [name=kind]'].value,'粮食购销合同');assert.match(nodes['#agContractSources'].innerHTML,/checked/);nodes['#mform [name=kind]'].onchange();nodes['#mform [name=kind]'].value='通用合同';nodes['#mform [name=sourceKind]'].value='sales';nodes['#mform [name=sourceKind]'].onchange();assert.equal(nodes['#mform [name=kind]'].value,'通用合同');assert.ok(form.onSubmit);
});
test('native Android MIME selection distinguishes capture-only image input, multi-file and PDF accept types',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agri-camera-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const harness=`import com.xerp.client.AttachmentSelection;import java.util.Arrays;public class CameraHarness { public static void main(String[] args){ if(!AttachmentSelection.imagesOnly(new String[]{"image/*"}))throw new AssertionError();if(AttachmentSelection.imagesOnly(new String[]{"image/*,application/pdf"}))throw new AssertionError();if(AttachmentSelection.imagesOnly(new String[]{}))throw new AssertionError();String[] x=AttachmentSelection.mimeTypes(new String[]{".jpg,.png,.pdf","image/png","bogus"});if(!Arrays.equals(x,new String[]{"image/jpeg","image/png","application/pdf"}))throw new AssertionError(Arrays.toString(x));} }`;fs.writeFileSync(path.join(dir,'CameraHarness.java'),harness);const bin=n=>process.env.XERP_JAVA_HOME?path.join(process.env.XERP_JAVA_HOME,'bin',n):n;
 const c=spawnSync(bin('javac'),['-encoding','UTF-8','-d',dir,path.resolve(import.meta.dirname,'../android/src/com/xerp/client/AttachmentSelection.java'),path.join(dir,'CameraHarness.java')],{encoding:'utf8'});assert.equal(c.status,0,c.stdout+c.stderr);const r=spawnSync(bin('java'),['-cp',dir,'CameraHarness'],{encoding:'utf8'});assert.equal(r.status,0,r.stdout+r.stderr);
});
test('sales save waits for tier quote and never silently saves failed automatic pricing; manual confirmation is allowed',()=>{
 const notices=[],ctx=run(['agPricingReady'],{toast:x=>notices.push(x)});assert.equal(ctx.agPricingReady([{agQuotePending:true}]),false);assert.equal(ctx.agPricingReady([{agQuoteError:'network'}]),false);assert.equal(ctx.agPricingReady([{agQuoteError:'network',priceEdited:true}]),true);assert.equal(ctx.agPricingReady([{}]),true);assert.equal(notices.length,2);
});
