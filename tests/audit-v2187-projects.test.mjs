import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {setup,key} from './helpers/audit-v2182.mjs';
async function project(t){const h=await setup(t,false),reviewer=await h.user(['project.view','project.all','project.approve','project.accept','project.document','project.publish','project.upload','project.edit']);const p=await h.write('/api/projects',{name:key(),managerId:reviewer.id});return {h,p,reviewer};}
async function activate(h,p,r){p=await h.write(`/api/projects/${p.id}/actions/submit`,{version:p.version});return h.ok('POST',`/api/projects/${p.id}/actions/approve`,{version:p.version,idempotencyKey:key()},r.token);}
async function upload(h,p,text){const buf=Buffer.from('%PDF-1.7\n'+text),u=await h.write(`/api/projects/${p.id}/uploads`,{name:'drawing.pdf',size:buf.length,sha256:crypto.createHash('sha256').update(buf).digest('hex')});await h.write(`/api/projects/${p.id}/uploads/${u.id}/chunks`,{seq:0,data:buf.toString('base64')});return h.write(`/api/projects/${p.id}/uploads/${u.id}/complete`);}
test('P2-11 approved cancellation of child tasks/production does not deadlock parent acceptance',async t=>{
 const {h,p,reviewer}=await project(t);const parent=await h.write(`/api/projects/${p.id}/tasks`,{name:'父任务'}),child=await h.write(`/api/projects/${p.id}/tasks`,{name:'取消的子任务',parentId:parent.id});await activate(h,p,reviewer);
 const change=await h.write(`/api/projects/${p.id}/plan-changes`,{reason:'取消多余子任务',tasks:[{id:child.id,cancel:true}]});await h.ok('POST',`/api/projects/${p.id}/plan-changes/${change.id}/approve`,{idempotencyKey:key()},reviewer.token);
 const raw=await h.product(),finished=await h.product({stock:0});await h.ok('PUT',`/api/products/${finished.id}/bom`,{lines:[{productId:raw.id,qty:1}]});const mo=await h.write(`/api/projects/${p.id}/production-orders`,{productId:finished.id,qty:1,taskId:parent.id});await h.write(`/api/projects/${p.id}/production-orders/${mo.id}/cancel`,{reason:'取消重复生产'});
 const pending=await h.write(`/api/projects/${p.id}/tasks/${parent.id}/status`,{version:parent.version,status:'待验收',note:'有效工作已完成'});const done=await h.ok('POST',`/api/projects/${p.id}/tasks/${parent.id}/status`,{version:pending.version,status:'已完成',note:'独立验收通过',idempotencyKey:key()},reviewer.token);assert.equal(done.status,'已完成');
});
test('P3-01 rejected drawing corrects same revision with retained rejection/file history and independent review',async t=>{
 const {h,p,reviewer}=await project(t);await activate(h,p,reviewer);const original=await upload(h,p,'原图');let v=await h.write(`/api/projects/${p.id}/documents`,{title:'图纸',fileId:original.id,revision:'A'});await h.write(`/api/projects/${p.id}/document-versions/${v.id}/actions/submit`);await h.ok('POST',`/api/projects/${p.id}/document-versions/${v.id}/actions/reject`,{reason:'尺寸有误',idempotencyKey:key()},reviewer.token);
 const corrected=await upload(h,p,'修正尺寸');assert.equal((await h.admin('POST',`/api/projects/${p.id}/document-versions/${v.id}/actions/revise`,{fileId:corrected.id,idempotencyKey:key()},reviewer.token)).status,403);
 v=await h.write(`/api/projects/${p.id}/document-versions/${v.id}/actions/revise`,{fileId:corrected.id,changeNote:'已更正尺寸'});assert.equal(v.revision,'A');assert.equal(v.fileId,corrected.id);assert.equal(v.previousFiles[0].fileId,original.id);assert.equal(v.previousFiles[0].rejectReason,'尺寸有误');await h.write(`/api/projects/${p.id}/document-versions/${v.id}/actions/submit`);
 assert.equal((await h.admin('POST',`/api/projects/${p.id}/document-versions/${v.id}/actions/publish`,{idempotencyKey:key()})).status,403);const published=await h.ok('POST',`/api/projects/${p.id}/document-versions/${v.id}/actions/publish`,{idempotencyKey:key()},reviewer.token);assert.equal(published.status,'已发布');
});
