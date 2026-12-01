// Real HTTP + SQLite integration. No mocks for stock/cost posting.
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
const root=path.resolve(import.meta.dirname,'..'),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'xerp-project-'));
let server,base,admin,manager,worker,db,logs='';
const key=()=>crypto.randomUUID(),date=()=>new Date().toISOString().slice(0,10);
const all=['project.view','project.create','project.edit','project.approve','project.close','project.all','project.task','project.work','project.accept','project.document','project.download','project.upload','project.publish','project.cost','project.costedit','project.costapprove','project.export','inv.cost','inv.view','inv.in','inv.out','inv.others','production.view','production.create','production.issue','production.complete','production.others','bom','prod.view','sales','purchase','parties','parties.all','finance','expense'];
async function req(method,url,body,token=admin){const r=await fetch(base+url,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,body:await r.json()};}
async function ok(method,url,body,token=admin){const r=await req(method,url,body,token);assert.equal(r.status,200,JSON.stringify(r));return r.body;}
async function bad(status,method,url,body,token=admin){const r=await req(method,url,body,token);assert.equal(r.status,status,JSON.stringify(r));return r.body;}
const write=(url,body={},token=admin)=>ok('POST',url,{idempotencyKey:key(),...body},token);
async function user(perms){const name='pm'+key().slice(0,7),role=await ok('POST','/api/roles',{name,perms});const u=await ok('POST','/api/users',{username:name,name,password:'testing1234',roleId:role.id});const l=await ok('POST','/api/login',{username:name,password:'testing1234'},null);return {...l,user:u};}
async function project(extra={},token=admin){return write('/api/projects',{name:'项目'+key(),...extra},token);}
async function action(p,a,extra={},token=admin){return write(`/api/projects/${p.id}/actions/${a}`,{version:p.version,...extra},token);}
async function active(extra={}){let p=await project(extra);p=await action(p,'submit');p=await action(p,'approve',{},manager.token);return p;}
async function product(extra={}){return ok('POST','/api/products',{name:'产品'+key(),unit:'个',...extra});}
async function production(p,extra={}){const m=await product({stock:100,cost:1.23}),f=await product();await ok('PUT',`/api/products/${f.id}/bom`,{lines:[{productId:m.id,qty:2}]});const o=await write(`/api/projects/${p.id}/production-orders`,{productId:f.id,qty:3,...extra});return {m,f,o};}
before(async()=>{const probe=net.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r));base='http://127.0.0.1:'+port;
server=spawn(process.execPath,[path.join(root,'src/server.js'),'--data',tmp,'--port',String(port),'--host','127.0.0.1'],{env:{...process.env,XERP_STATS_URL:'',XERP_FEEDBACK_URL:'',XERP_CLOUD_URL:'',XERP_DEMO:'0'},stdio:['ignore','pipe','pipe']});server.stdout.on('data',x=>logs+=x);server.stderr.on('data',x=>logs+=x);
for(let i=0;i<100;i++){try{if((await fetch(base+'/api/ping')).ok)break;}catch{}if(server.exitCode!==null)throw Error(logs);await new Promise(r=>setTimeout(r,50));}
admin=(await ok('POST','/api/login',{username:'admin',password:'admin123'},null)).token;
await ok('PUT','/api/settings',{modules:['projects','inventory','products','production','bom','sales','purchase','parties','finance','hr']});
manager=await user(all);worker=await user(['project.view','project.work','project.document']);db=new DatabaseSync(path.join(tmp,'erp.db'));
});
after(async()=>{if(server?.exitCode===null){server.kill();await once(server,'exit');}db?.close();fs.rmSync(tmp,{recursive:true,force:true});});

test('阶段1：立项编号、幂等、乐观锁、独立批准与计划基线',async()=>{const b={name:'幂等'+key(),idempotencyKey:key()};const p=await ok('POST','/api/projects',b);assert.deepEqual(await ok('POST','/api/projects',b),p);await bad(409,'POST','/api/projects',{...b,name:'冲突'});await bad(409,'PUT',`/api/projects/${p.id}`,{...b,idempotencyKey:key(),version:0});let z=await action(p,'submit');await bad(403,'POST',`/api/projects/${p.id}/actions/approve`,{version:z.version,idempotencyKey:key()});z=await action(z,'approve',{},manager.token);assert.equal(z.status,'执行中');const d=await ok('GET',`/api/projects/${p.id}`);assert.equal(d.baselines.length,1);assert.ok(z.no);});
test('阶段1：项目成员隔离覆盖列表、详情、旧 data 和写入口',async()=>{const p=await project();await bad(403,'GET',`/api/projects/${p.id}`,undefined,worker.token);assert.ok(!(await ok('GET','/api/projects',undefined,worker.token)).some(x=>x.id===p.id));assert.ok(!(await ok('GET','/api/data',undefined,worker.token)).data.projects.some(x=>x.id===p.id));await write(`/api/projects/${p.id}/members`,{userId:worker.user.id},admin);assert.equal((await ok('GET',`/api/projects/${p.id}`,undefined,worker.token)).project.id,p.id);});
test('阶段1：任务依赖防循环、权重进度、独立验收',async()=>{let p=await project();const t=await write(`/api/projects/${p.id}/tasks`,{name:'设计',weight:3}),u=await write(`/api/projects/${p.id}/tasks`,{name:'装配',weight:1});await write(`/api/projects/${p.id}/dependencies`,{beforeId:t.id,afterId:u.id});await bad(400,'POST',`/api/projects/${p.id}/dependencies`,{beforeId:u.id,afterId:t.id,idempotencyKey:key()});p=await action(p,'submit');p=await action(p,'approve',{},manager.token);await bad(409,'POST',`/api/projects/${p.id}/tasks/${u.id}/status`,{status:'进行中',version:u.version,idempotencyKey:key()});let x=await write(`/api/projects/${p.id}/tasks/${t.id}/status`,{status:'待验收',progress:99,version:t.version});await bad(403,'POST',`/api/projects/${p.id}/tasks/${t.id}/status`,{status:'已完成',version:x.version,idempotencyKey:key()});await write(`/api/projects/${p.id}/tasks/${t.id}/status`,{status:'已完成',version:x.version},manager.token);assert.equal((await ok('GET',`/api/projects/${p.id}`)).progress.percent,75);});
test('阶段1：从任务创建生产复用 BOM 和唯一库存过账',async()=>{let p=await project();const t=await write(`/api/projects/${p.id}/tasks`,{name:'制造',kind:'生产工序'});p=await action(p,'submit');p=await action(p,'approve',{},manager.token);const {m,o}=await production(p,{taskId:t.id});const b={idempotencyKey:key()};await ok('POST',`/api/production-orders/${o.id}/issue`,b);await ok('POST',`/api/production-orders/${o.id}/issue`,b);assert.equal(JSON.parse(db.prepare("SELECT data FROM docs WHERE col='products' AND id=?").get(m.id).data).stock,94);await write(`/api/production-orders/${o.id}/complete`);const d=await ok('GET',`/api/production-orders/${o.id}`);assert.equal(d.projectId,p.id);assert.equal(d.taskId,t.id);assert.equal(d.costs.totalCents,738);});
test('阶段1：结项检查未结事项，项目取消不隐式冲库存',async()=>{const p=await active();await production(p);await bad(409,'POST',`/api/projects/${p.id}/actions/accept`,{version:p.version,idempotencyKey:key()});await bad(409,'POST',`/api/projects/${p.id}/actions/cancel`,{version:p.version,reason:'取消',idempotencyKey:key()});});
