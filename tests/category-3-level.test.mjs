import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {start} from './helpers/open-api.mjs';
const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
const paths=['电子产品','电子产品/手机','电子产品/手机/智能手机'];
const setup=async t=>{const h=await start();t.after(()=>h.close());await h.ok('PUT','/api/settings',{modules:['inventory','products','sales','purchase','parties','finance']});return h;};
const data=async h=>(await h.ok('GET','/api/data')).data;
const product=(h,name,category)=>h.ok('POST','/api/products',{name,category,unit:'个',stock:10,cost:5,price:10});
const cats=(h,b)=>h.ok('PUT','/api/categories',b);
function ui(){const c=vm.createContext({db:{settings:{categories:paths},products:[{id:'a',category:paths[2]},{id:'b',category:paths[1]},{id:'c',category:'电子产品/配件/线缆'}]},CATS:[]});vm.runInContext(html.slice(html.indexOf('const catBase ='),html.indexOf('const units =')),c);return c;}
const run=(c,s)=>vm.runInContext(s,c);
test('source path helpers include inferred parents and all descendants but never similar sibling prefixes',()=>{
 const c=ui();assert.deepEqual(Array.from(run(c,"catPaths(['电子产品/手机/智能手机'])")),paths);
 assert.deepEqual(Array.from(run(c,'catParentChoices(cats())')),['电子产品','电子产品/手机','电子产品/配件']);
 assert.equal(run(c,"catMatch('电子产品/手机/智能手机','电子产品')"),true);assert.equal(run(c,"catMatch('电子产品/手机/智能手机','电子产品/手机')"),true);assert.equal(run(c,"catMatch('电子产品/手机壳/玻璃','电子产品/手机')"),false);
 for(const path of ['a/b/c/d','a//b','/a','a/','a/'+ 'x'.repeat(41)]){c.path=path;assert.equal(run(c,'validCategoryPath(path)'),false,path);}
});
test('create categories up to level three, normalize path spacing and infer absent parent records',async t=>{
 const h=await setup(t);const r=await cats(h,{list:[' 电子产品 / 手机 / 智能手机 ']});assert.deepEqual(r.categories,paths);
 const p=await product(h,'三级商品',' 电子产品 / 手机 / 智能手机 ');assert.equal(p.category,paths[2]);
 assert.equal((await h.ok('GET','/api/data')).settings.categories.length,3);
 const long=['甲'.repeat(40),'乙'.repeat(40),'丙'.repeat(40)].join('/');assert.equal((await cats(h,{list:[long]})).categories.at(-1),long);assert.equal((await product(h,'长分类',long)).category,long);
});
test('API rejects fourth level, empty segments, overlong names and malformed lists without altering stored data',async t=>{
 const h=await setup(t);await cats(h,{list:paths});const p=await product(h,'边界商品',paths[2]);
 for(const path of ['电子产品/手机/智能手机/安卓','电子产品//手机','/电子产品','电子产品/','甲'.repeat(41)]){
  assert.equal((await h.admin('PUT','/api/categories',{list:[path]})).status,400,path);
  assert.equal((await h.admin('POST','/api/products',{name:'不应创建',unit:'个',category:path})).status,400,path);
  assert.equal((await h.admin('PUT',`/api/products/${p.id}`,{...p,category:path})).status,400,path);
 }
 assert.equal((await h.admin('PUT','/api/categories',{list:'wrong'})).status,400);
 assert.deepEqual((await h.ok('GET','/api/data')).settings.categories,paths);assert.equal((await data(h)).products.length,1);assert.equal((await data(h)).products[0].category,paths[2]);
});
test('root and intermediate rename update every descendant and product, preserve stock, and support existing-category merges',async t=>{
 const h=await setup(t);await cats(h,{list:[...paths,'数码','数码/手机/智能手机']});const a=await product(h,'智能机',paths[2]),b=await product(h,'功能机',paths[1]),c=await product(h,'同名合并','数码/手机/智能手机');
 let r=await cats(h,{rename:{from:'电子产品',to:'数码'}});assert.equal(r.changed,2);assert.ok(r.categories.includes('数码/手机/智能手机'));assert.ok(!r.categories.some(c=>c.startsWith('电子产品')));
 r=await cats(h,{rename:{from:'数码/手机',to:'数码/通信'}});assert.equal(r.changed,3);const d=await data(h);assert.equal(d.products.find(p=>p.id===a.id).category,'数码/通信/智能手机');assert.equal(d.products.find(p=>p.id===b.id).category,'数码/通信');assert.equal(d.products.find(p=>p.id===c.id).category,'数码/通信/智能手机');assert.ok(d.products.every(p=>p.stock===10&&p.cost===5));
});
test('rename validates the complete subtree, prevents cycles and rolls back on fourth-level moves',async t=>{
 const h=await setup(t);await cats(h,{list:paths});const p=await product(h,'保留商品',paths[2]);const before=await h.ok('GET','/api/data');
 for(const [from,to]of [['电子产品','设备/电子产品'],['电子产品','电子产品/手机'],['电子产品/手机','数码/设备/手机']]){
  const r=await h.admin('PUT','/api/categories',{list:['电子产品'],rename:{from,to}});assert.equal(r.status,400,JSON.stringify(r));
  const after=await h.ok('GET','/api/data');assert.deepEqual(after.settings.categories,before.settings.categories);assert.deepEqual(after.data.products,before.data.products);
 }
 assert.equal((await cats(h,{rename:{from:paths[2],to:'电子产品/手机/安卓手机'}})).changed,1);assert.equal((await data(h)).products.find(x=>x.id===p.id).category,'电子产品/手机/安卓手机');
});
test('deleting parents is blocked even when a stale request hides metadata children or children exist only on products; leaf deletion never deletes products',async t=>{
 const h=await setup(t);await cats(h,{list:paths});const p=await product(h,'叶子商品',paths[2]);
 for(const name of paths.slice(0,2))assert.equal((await h.admin('PUT','/api/categories',{list:[name],remove:name})).status,400);
 await cats(h,{list:[]});assert.equal((await h.admin('PUT','/api/categories',{list:['电子产品'],remove:'电子产品'})).status,400);
 let r=await cats(h,{list:paths,remove:paths[2]});assert.equal(r.changed,1);assert.ok(!r.categories.includes(paths[2]));assert.equal((await data(h)).products.find(x=>x.id===p.id).category,'');assert.equal((await data(h)).products.find(x=>x.id===p.id).stock,10);
 r=await cats(h,{list:r.categories,remove:paths[1]});assert.deepEqual(r.categories,['电子产品']);await cats(h,{list:r.categories,remove:'电子产品'});assert.deepEqual((await h.ok('GET','/api/data')).settings.categories,[]);
});
test('stocktake by parent category includes every descendant and excludes similarly named sibling branches',async t=>{
 const h=await setup(t);const a=await product(h,'智能',paths[2]),b=await product(h,'手机',paths[1]),c=await product(h,'根级',paths[0]),other=await product(h,'配件','电子产品/手机壳/玻璃');
 const root=await h.ok('POST','/api/checkdocs',{category:paths[0],wh:'w1'});assert.deepEqual(new Set(root.lines.map(l=>l.productId)),new Set([a.id,b.id,c.id,other.id]));
 const middle=await h.ok('POST','/api/checkdocs',{category:paths[1],wh:'w1'});assert.deepEqual(new Set(middle.lines.map(l=>l.productId)),new Set([a.id,b.id]));
 const leaf=await h.ok('POST','/api/checkdocs',{category:paths[2],wh:'w1'});assert.deepEqual(leaf.lines.map(l=>l.productId),[a.id]);
});
test('Excel/API product import accepts level three and reports invalid level four explicitly; backup restores full paths',async t=>{
 const h=await setup(t);const rows=[{sku:'THREE',name:'三级导入',category:paths[2],unit:'个'},{sku:'FOUR',name:'不应导入',category:paths[2]+'/安卓',unit:'个'}];
 const failed=await h.admin('POST','/api/products/import',{rows});assert.equal(failed.status,400);assert.match(failed.data.error,/三级/);assert.match(failed.data.error,/数据未做任何改动/);assert.equal((await data(h)).products.length,0);
 const r=await h.ok('POST','/api/products/import',{rows:[rows[0]]});assert.equal(r.created,1);assert.equal((await data(h)).products.find(p=>p.sku==='THREE').category,paths[2]);assert.ok(!(await data(h)).products.some(p=>p.sku==='FOUR'));
 await cats(h,{list:paths});const backup=await h.ok('GET','/api/backup');await h.ok('POST','/api/restore',backup);assert.deepEqual((await h.ok('GET','/api/data')).settings.categories,paths);
 const bad=structuredClone(backup);bad.data.products[0].category=paths[2]+'/安卓';assert.equal((await h.admin('POST','/api/restore',bad)).status,400);assert.equal((await data(h)).products[0].category,paths[2]);
});
function source(name){const a=html.indexOf('function '+name+'(');const end=html.slice(a+1).search(/\n(?:async )?function /);return html.slice(a,end<0?undefined:a+1+end);}
test('actual category manager offers second-level parents, excludes third-level parents, counts descendants and blocks invalid add/rename/delete',()=>{
 const c=ui(),nodes={'#nlNew':{value:'智能手机',focus(){}},'#nlParent':{value:'电子产品/手机'}};const calls=[],messages=[],confirmations=[];
 Object.assign(c,{can:()=>true,toast:(...x)=>messages.push(x),esc:x=>String(x??''),tbtn:()=>'',ic:()=>'',modalHead:x=>x,openModal:s=>c.markup=s,$:id=>nodes[id]??(nodes[id]={}),nlSave:(...x)=>calls.push(x),confirmBox:(...x)=>confirmations.push(x)});
 c.NL={cat:{title:'商品分类',what:'分类',perm:'prod.edit',parent:true,rows:()=>c.db.products,list:()=>run(c,'cats()'),field:'category',thing:'商品',none:'未分类',unit:'个商品',ph:'名称',cnt:'商品数'}};
 vm.runInContext(['nlManage','nlAdd','nlRename','nlDel'].map(source).join('\n'),c);c.nlManage('cat');const select=/<select[^>]+id="nlParent"[\s\S]*?<\/select>/.exec(c.markup)[0];assert.match(select,/value="电子产品\/手机"/);assert.doesNotMatch(select,/value="电子产品\/手机\/智能手机"/);assert.match(c.markup,/第 3 级/);assert.match(c.markup,/数量含全部子分类/);
 nodes['#nlNew'].value='安卓';c.nlAdd('cat');assert.equal(calls.at(-1)[1].list.at(-1),'电子产品/手机/安卓');const count=calls.length;
 nodes['#nlParent'].value=paths[2];c.nlAdd('cat');assert.equal(calls.length,count);assert.match(messages.at(-1)[0],/三级/);
 nodes['#nlN0']={dataset:{old:'电子产品'},value:'设备/电子产品',focus(){}};c.nlRename('cat',0);assert.equal(calls.length,count);assert.match(messages.at(-1)[0],/三级/);c.nlDel('cat',0);assert.equal(confirmations.length,0);assert.match(messages.at(-1)[0],/子分类/);
});
test('product picker and inventory/product filters use prefix matching, and department management keeps its original behavior',()=>{
 const a=html.indexOf('function productPicker('),b=html.indexOf('/* ----------',a);const picker=html.slice(a,b);assert.match(picker,/catPaths\(db.products.map/);assert.match(picker,/catMatch\(p.category \|\| '未分类',cat\)/);
 const c=ui();c.db.products=[{category:paths[2]},{category:paths[1]},{category:'电子产品/手机壳/玻璃'}];assert.equal(run(c,"db.products.filter(p=>catMatch(p.category,'电子产品/手机')).length"),2);
 assert.match(html,/test:\(p, v\) => catMatch\(p.category, v\)/);assert.match(html,/dept: \{title:'部门'/);
});
