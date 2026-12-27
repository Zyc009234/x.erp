import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup,day,key} from './helpers/audit-v2182.mjs';
test('P2-23 disabled custom choices can be retained/removed but cannot be newly assigned to other products',async t=>{
 const h=await setup(t,false),options=[{id:'old',name:'旧选项'},{id:'new',name:'新选项'}];
 const f=await h.ok('POST','/api/product-fields',{code:'single',name:'单选',type:'select',options}),m=await h.ok('POST','/api/product-fields',{code:'multi',name:'多选',type:'multiselect',options});
 const p=await h.product({customValues:{[f.id]:'old',[m.id]:['old','new']}}),other=await h.product();
 for(const field of [f,m])await h.ok('PUT',`/api/product-fields/${field.id}`,{...field,options:[{...options[0],enabled:false},options[1]]});
 const edited=await h.ok('PUT',`/api/products/${p.id}`,{name:'只修改名称',customValues:{[f.id]:'old',[m.id]:['old','new']}});assert.equal(edited.customValues[f.id],'old');assert.deepEqual(edited.customValues[m.id],['old','new']);
 assert.equal((await h.admin('PUT',`/api/products/${other.id}`,{customValues:{[f.id]:'old'}})).status,400);
 assert.equal((await h.admin('PUT',`/api/products/${other.id}`,{customValues:{[m.id]:['old']}})).status,400);
 const changed=await h.ok('PUT',`/api/products/${p.id}`,{customValues:{[f.id]:'new',[m.id]:['new']}});assert.equal(changed.customValues[f.id],'new');assert.deepEqual(changed.customValues[m.id],['new']);
});

test('P2-29 server publishes its authoritative business date, timezone and instant',async t=>{
 const h=await setup(t,false),{meta}=await h.ok('GET','/api/data');assert.ok(Number.isFinite(Date.parse(meta.serverTime)));
 assert.equal(new Intl.DateTimeFormat('en-CA',{timeZone:meta.timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(meta.serverTime)),meta.businessDate);
});

test('P2-28 order and finance date validation rejects impossible dates and accepts real leap days',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party();
 for(const date of ['2026-02-31','2026-02-29','2026-13-01','2026-00-01','2026-01-00']){
  assert.equal((await h.admin('POST','/api/orders/sales',{partyId:c.id,date,items:[{productId:p.id,qty:1,price:10}]})).status,400,date);
  assert.equal((await h.admin('POST','/api/finance',{date,type:'income',category:'其他收入',amount:1})).status,400,date);
 }
 assert.equal((await h.ok('POST','/api/orders/sales',{partyId:c.id,date:'2028-02-29',items:[{productId:p.id,qty:1,price:10}]})).date,'2028-02-29');
 assert.equal((await h.ok('POST','/api/finance',{date:'2024-02-29',type:'income',category:'其他收入',amount:1})).date,'2024-02-29');
});

test('P2-27 admin account-management self password reset revokes other sessions and keeps only the active one',async t=>{
 const h=await setup(t,false),other=(await h.ok('POST','/api/login',{username:'admin',password:'open-test-123'},null)).token;
 const admin=(await h.ok('GET','/api/users')).find(x=>x.username==='admin');
 await h.ok('PUT',`/api/users/${admin.id}`,{roleId:'admin',name:admin.name,password:'new-audit-password'});
 assert.equal((await h.admin('GET','/api/data',undefined,other)).status,401);assert.equal((await h.admin('GET','/api/data')).status,200);
 assert.equal((await h.admin('POST','/api/login',{username:'admin',password:'open-test-123'},null)).status,401);
 assert.ok((await h.ok('POST','/api/login',{username:'admin',password:'new-audit-password'},null)).token);
});

test('P2-25 invoice party and direction must match its order; mismatches leave no invoice',async t=>{
 const h=await setup(t,false),p=await h.product(),a=await h.party(),b=await h.party(),s=await h.party(true);
 const o=await h.ok('POST','/api/orders/sales',{partyId:b.id,date:day(),items:[{productId:p.id,qty:1,price:10}]}),body={date:day(),dir:'out',partyId:a.id,amount:10,orderKind:'sales',orderId:o.id};
 assert.equal((await h.admin('POST','/api/invoices',body)).status,400);assert.equal((await h.data()).invoices.length,0);
 assert.equal((await h.admin('POST','/api/invoices',{...body,partyId:'',partyName:a.name})).status,400);
 const good=await h.ok('POST','/api/invoices',{...body,partyId:b.id});assert.equal(good.partyId,b.id);
 assert.equal((await h.admin('POST','/api/invoices',{...body,dir:'in',partyId:s.id})).status,400);
 const o2=await h.ok('POST','/api/orders/sales',{partyId:b.id,date:day(),items:[{productId:p.id,qty:1,price:10}]});
 const inferred=await h.ok('POST','/api/invoices',{...body,orderId:o2.id,partyId:'',partyName:b.name});assert.equal(inferred.partyId,b.id);
});

test('P2-24 generated effective contracts cannot return to draft and require an explicit new revision',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party(),o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:10}]});
 const ct=await h.write(`/api/orders/sales/${o.id}/contracts`,{version:o.version});
 const active=await h.ok('PUT',`/api/contracts/${ct.id}`,{...ct,version:ct.version,status:'执行中'});
 assert.equal((await h.admin('PUT',`/api/contracts/${ct.id}`,{...active,status:'草稿'})).status,409);
 assert.equal((await h.admin('PUT',`/api/contracts/${ct.id}`,{...active,content:'覆盖正文'})).status,409);
 const revision=await h.write(`/api/orders/sales/${o.id}/contracts`,{version:o.version,newRevision:true});assert.equal(revision.status,'草稿');assert.equal(revision.previousContractId,ct.id);
 assert.equal((await h.data()).contracts.find(x=>x.id===ct.id).content,active.content);
});

test('P2-37 payroll excludes employees hired after the payroll month; legacy dates and existing leavers still settle',async t=>{
 const h=await setup(t,false);
 const existing=await h.ok('POST','/api/employees',{name:'原员工',salary:1000,joinDate:'2025-01-01',status:'在职'});
 const later=await h.ok('POST','/api/employees',{name:'后入职',salary:2000,joinDate:'2026-12-01',status:'在职'});
 const legacy=await h.ok('POST','/api/employees',{name:'历史无入职日期',salary:3000,status:'在职'});
 let p=await h.ok('POST','/api/payrolls/generate',{month:'2026-11'});assert.deepEqual(p.items.map(x=>x.empId).sort(),[existing.id,legacy.id].sort());assert.equal(p.totalPay,4000);
 p=await h.ok('POST','/api/payrolls/generate',{month:'2026-12'});assert.ok(p.items.some(x=>x.empId===later.id));assert.equal(p.totalPay,6000);
 assert.equal((await h.admin('POST','/api/payrolls/generate',{month:'2026-13'})).status,400);
});

test('P2-38 repair parts reject unknown units atomically and use configured unit conversion and price',async t=>{
 const h=await setup(t,false),p=await h.product({stock:30,price:10,units:[{name:'箱',rate:3}]});
 assert.equal((await h.admin('POST','/api/repairs',{deviceName:'机器',parts:[{productId:p.id,unit:'不存在',qty:2}]})).status,400);
 assert.equal((await h.data()).repairOrders.length,0);assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,30);
 const r=await h.ok('POST','/api/repairs',{deviceName:'机器',parts:[{productId:p.id,unit:'箱',qty:2}]});assert.equal(r.parts[0].qty,6);assert.equal(r.parts[0].price,30);assert.equal(r.parts[0].amount,60);assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,24);
});
