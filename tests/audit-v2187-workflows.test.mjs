import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {setup,day} from './helpers/audit-v2182.mjs';
const init=async t=>{const h=await setup(t,false);await h.ok('PUT','/api/settings',{agriApproval:{farm:false,grain:false},modules:['inventory','products','sales','purchase','parties','finance','hr','agri','repairs','projects','production','bom']});return h;};
const employee=(h,b={})=>h.ok('POST','/api/employees',{name:'临工',status:'临工',dailyWage:200,...b});
const farm=(h,e,b={})=>h.ok('POST','/api/farm-logs',{task:'采收',date:day(),laborCount:1,laborHours:8,laborRate:20,laborEmpId:e.id,syncPayroll:true,...b});
const wages=h=>h.ok('POST','/api/payrolls/generate',{month:day().slice(0,7)});
test('P1-12 repair shortages produce valid visible purchase orders in the selected warehouse',async t=>{
 const h=await init(t),p=await h.product({stock:1}),sup=await h.party(true),w=await h.ok('POST','/api/warehouses',{name:'维修仓'});const r=await h.ok('POST','/api/repairs',{deviceName:'缺料',wh:w.id,parts:[{productId:p.id,qty:3}],autoPurchaseOnLack:true});
 const po=(await h.data()).purchases.find(x=>x.id===r.autoPurchaseId);assert.ok(po);assert.equal(po.supplierId,sup.id);assert.equal(po.items[0].productId,p.id);assert.equal(po.items[0].qty,3);assert.equal(po.status,'待审核');
 await h.ok('POST',`/api/orders/purchase/${po.id}/approve`,{});await h.ok('POST',`/api/orders/purchase/${po.id}/inbound`,{wh:w.id});assert.equal((await h.data()).products.find(x=>x.id===p.id).wh[w.id],0);
 await h.ok('PUT','/api/settings',{allowNegativeStock:true});const negative=await h.ok('POST','/api/repairs',{deviceName:'已启用全局负库存',wh:w.id,parts:[{productId:p.id,qty:1}],autoPurchaseOnLack:true});assert.ok((await h.data()).purchases.some(x=>x.id===negative.autoPurchaseId));
 const u=await h.user(['sales','inv.out']);assert.equal((await h.admin('POST','/api/repairs',{deviceName:'无采购权限',wh:w.id,parts:[{productId:p.id,qty:1}],autoPurchaseOnLack:true},u.token)).status,403);
});
test('P1-13/14 farm piece wages count once and removal invalidates unpaid payroll without leaving attendance',async t=>{
 const h=await init(t),e=await employee(h),f=await farm(h,e);let pay=await wages(h);assert.equal(pay.items[0].netPay,160);assert.equal(pay.items[0].days,0);
 await h.ok('DELETE','/api/farm-logs/'+f.id);assert.ok(!(await h.data()).attendance.some(x=>x.id===f.attendanceId));assert.equal((await h.admin('POST',`/api/payrolls/${pay.id}/pay`,{})).status,409);
 pay=await wages(h);assert.equal(pay.items[0].netPay,0);const f2=await farm(h,e);pay=await wages(h);await h.ok('POST',`/api/payrolls/${pay.id}/pay`,{});assert.equal((await h.admin('DELETE','/api/farm-logs/'+f2.id)).status,409);
});
test('P1-15/16 commission is tied to employee ID and job snapshot across duplicates, renames and rate changes',async t=>{
 const h=await init(t),a=await employee(h,{name:'同名',status:'在职',salary:0,commissionPct:10}),b=await employee(h,{name:'同名',status:'在职',salary:0,commissionPct:10});
 assert.equal((await h.admin('POST','/api/repairs',{deviceName:'歧义维修',technician:'同名',laborFee:100,commissionPct:20})).status,409);
 const r=await h.ok('POST','/api/repairs',{deviceName:'指定技师',technicianId:a.id,laborFee:100,commissionPct:20,status:'已完工'});assert.equal(r.technicianId,a.id);
 await h.ok('PUT','/api/employees/'+a.id,{name:'已改名',commissionPct:50,status:'离职'});const pay=await wages(h);assert.equal(pay.items.find(x=>x.empId===a.id).commission,20);assert.equal(pay.items.find(x=>x.empId===b.id).commission,0);
 await h.ok('PUT','/api/repairs/'+r.id,{status:'已交付'});assert.equal((await h.data()).repairOrders.find(x=>x.id===r.id).commissionAmount,20);
 const legacy=new DatabaseSync(h.dir+'/erp.db');const old=JSON.parse(legacy.prepare("SELECT data FROM docs WHERE col='repairOrders' AND id=?").get(r.id).data);delete old.technicianId;old.technician='改名前姓名';legacy.prepare("UPDATE docs SET data=? WHERE col='repairOrders' AND id=?").run(JSON.stringify(old),r.id);legacy.close();assert.equal((await h.admin('POST','/api/payrolls/generate',{month:day().slice(0,7)})).status,409);
 await h.ok('PUT','/api/repairs/'+r.id,{approvedEdit:true,technicianId:a.id,commissionPct:20});assert.equal((await wages(h)).items.find(x=>x.empId===a.id).commission,20);
});
test('P1-17 employees with unpaid attendance/payroll cannot be deleted; archive preserves wages',async t=>{
 const h=await init(t),e=await employee(h);await h.ok('POST','/api/attendance',{empId:e.id,date:day(),days:1});await wages(h);assert.equal((await h.admin('DELETE','/api/employees/'+e.id)).status,409);await h.ok('PUT','/api/employees/'+e.id,{status:'离职'});assert.equal((await wages(h)).items.find(x=>x.empId===e.id).netPay,200);
});
test('P1-18/19 completed repair delivery cannot carry price edits and review permission does not override ownership',async t=>{
 const h=await init(t),u=await h.user(['sales']),r=await h.ok('POST','/api/repairs',{deviceName:'自己的维修',laborFee:100,status:'已完工'},u.token);
 assert.equal((await h.admin('PUT','/api/repairs/'+r.id,{status:'已交付',laborFee:1},u.token)).status,409);assert.equal((await h.ok('PUT','/api/repairs/'+r.id,{status:'已交付'},u.token)).totalAmount,100);
 const other=await h.ok('POST','/api/repairs',{deviceName:'别人维修'}),reviewer=await h.user(['sales','inv.approve']);assert.equal((await h.admin('DELETE','/api/repairs/'+other.id,{},reviewer.token)).status,403);
});
test('P1-21/P2-02 leaves survive reload/JSON restore and only HR can act for another employee',async t=>{
 const h=await init(t),u=await h.user(['sales']),e=await employee(h,{name:'关联员工',userId:u.id});const request={startDate:day(),endDate:day(),reason:'事假'};
 const l=await h.ok('POST','/api/leaves',request,u.token);assert.equal(l.empId,e.id);assert.ok((await h.data()).leaves.some(x=>x.id===l.id));const other=await employee(h,{name:'别人'});
 assert.equal((await h.admin('POST','/api/leaves',{...request,empId:other.id},u.token)).status,403);assert.equal((await h.admin('POST',`/api/leaves/${l.id}/approve`,{},u.token)).status,403);
 const outsider=await h.user(['sales']);assert.equal((await h.ok('GET','/api/data',undefined,outsider.token)).data.leaves.length,0);
 const backup=await h.ok('GET','/api/backup');assert.ok(backup.data.leaves.some(x=>x.id===l.id));await h.ok('POST','/api/restore',backup);assert.ok((await h.data()).leaves.some(x=>x.id===l.id));await h.ok('POST',`/api/leaves/${l.id}/approve`,{});
});
test('P2-04/05 farm payroll cannot silently skip employee/permissions and mixed plot attribution is refused',async t=>{
 const h=await init(t),a=await h.ok('POST','/api/field-plots',{name:'A',project:'A',crop:'稻',areaMu:5}),b=await h.ok('POST','/api/field-plots',{name:'B',project:'B',crop:'玉米',areaMu:10});
 assert.equal((await h.admin('POST','/api/farm-logs',{task:'混合',plotIds:[a.id,b.id]})).status,409);assert.equal((await h.admin('POST','/api/farm-logs',{task:'缺员工',syncPayroll:true,laborCount:1,laborHours:8,laborRate:20})).status,400);
 const u=await h.user(['agri']),e=await employee(h);assert.equal((await h.admin('POST','/api/farm-logs',{task:'无权同步',syncPayroll:true,laborEmpId:e.id,laborCount:1,laborHours:8,laborRate:20},u.token)).status,403);
 const ok=await h.ok('POST','/api/farm-logs',{task:'独立归集',plotIds:[b.id]});assert.equal(ok.areaMu,10);assert.equal(ok.project,'B');
});
test('P2-06/07 repair auxiliary units and deletion reversal preserve quantities, sales units and void logs',async t=>{
 const h=await init(t),p=await h.product({stock:100,units:[{name:'箱',rate:12}]});const r=await h.ok('POST','/api/repairs',{deviceName:'箱装配件',parts:[{productId:p.id,unit:'箱',qty:2,price:60}],status:'已完工'});let sd=(await h.data()).stockDocs.find(x=>x.id===r.stockDocId);assert.equal(sd.items[0].qty,24);assert.equal(sd.items[0].uqty,2);assert.equal(sd.items[0].sale,5);assert.equal(sd.items[0].usale,60);
 await h.ok('PUT','/api/repairs/'+r.id,{approvedEdit:true,addParts:[{productId:p.id,unit:'箱',qty:1,price:60}]});const extra=(await h.data()).stockDocs.find(x=>x.id===r.stockDocId).items[1];assert.equal(extra.qty,12);assert.equal(extra.uqty,1);assert.equal(extra.sale,5);assert.equal(extra.usale,60);
 await h.ok('PUT','/api/repairs/'+r.id,{approvedEdit:true,updatePartPrice:{index:0,price:120}});sd=(await h.data()).stockDocs.find(x=>x.id===r.stockDocId);assert.equal(sd.items[0].sale,10);
 await h.ok('DELETE','/api/repairs/'+r.id,{});const d=await h.data();assert.equal(d.products.find(x=>x.id===p.id).stock,100);assert.ok(d.stockLogs.filter(l=>l.ref===r.no).every(l=>l.voided));
});
