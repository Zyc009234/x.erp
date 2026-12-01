import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {start} from './helpers/open-api.mjs';
let h;
const day=()=>new Date().toLocaleDateString('en-CA');
before(async()=>{h=await start('portal');});after(async()=>h?.close());
test('company books stay isolated; cross-company report retains selection and reports unavailable books',async()=>{
 await h.ok('PUT','/api/settings',{modules:['finance']});
 const book=await h.ok('POST','/api/accounting/books',{idempotencyKey:crypto.randomUUID(),code:'primary',name:'默认账簿',startDate:day()});
 await h.ok('POST','/api/portal/companies',{code:'other',name:'第二公司'});
 const report=await h.ok('GET','/api/portal/accounting/report?companies=default,other&bookCode=primary');assert.equal(report.rows.length,2);assert.ok(report.rows.find(x=>x.company==='other').error);assert.equal(report.incomplete,true);
 assert.equal((await h.ok('GET','/api/accounting/books'))[0].id,book.id);
 await h.ok('POST','/api/portal/switch',{company:'other'});await h.ok('PUT','/api/settings',{modules:['finance']});assert.deepEqual(await h.ok('GET','/api/accounting/books'),[]);
 const b2=await h.ok('POST','/api/accounting/books',{idempotencyKey:crypto.randomUUID(),code:'primary',name:'第二账簿',startDate:day()});assert.notEqual(b2.id,book.id);
 const complete=await h.ok('GET','/api/portal/accounting/report?companies=default,other&bookCode=primary');assert.equal(complete.incomplete,false,JSON.stringify(complete));
});
