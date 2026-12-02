import crypto from 'node:crypto';
import {start} from './open-api.mjs';
export const key=()=>crypto.randomUUID();
export const day=()=>new Date().toLocaleDateString('en-CA');
export async function setup(t, accounting=true){
 const h=await start();t.after(()=>h.close());
 await h.ok('PUT','/api/settings',{modules:['inventory','products','sales','purchase','parties','finance','bom','production','projects','hr'],docApprove:{in:false,out:false}});
 h.write=(url,b={})=>h.ok('POST',url,{...b,idempotencyKey:key()});
 h.data=async()=> (await h.ok('GET','/api/data')).data;
 h.product=(b={})=>h.ok('POST','/api/products',{name:key(),unit:'个',stock:30,cost:5,price:10,...b});
 h.party=(supplier=false)=>h.ok('POST',supplier?'/api/suppliers':'/api/customers',{name:key()});
 h.user=async(perms)=>{const name='a'+key().slice(0,12),role=await h.ok('POST','/api/roles',{name,perms});const u=await h.ok('POST','/api/users',{username:name,name,roleId:role.id,password:'audit12345'});return {...u,username:name,token:(await h.ok('POST','/api/login',{username:name,password:'audit12345'},null)).token};};
 if(accounting){
  h.book=await h.write('/api/accounting/books',{code:'audit',name:'审计账簿',startDate:day().slice(0,7)+'-01',independentReview:false,legacyPolicy:'grossAsNet'});
  h.period=await h.write(`/api/accounting/books/${h.book.id}/periods`,{start:day().slice(0,7)+'-01',end:new Date(new Date().getFullYear(),new Date().getMonth()+1,0).toLocaleDateString('en-CA')});
 }
 h.generate=()=>h.write(`/api/accounting/books/${h.book.id}/generate`);
 h.vouchers=()=>h.ok('GET',`/api/accounting/books/${h.book.id}/vouchers`);
 h.post=async(v)=>{const a=await h.write(`/api/accounting/vouchers/${v.id}/actions/approve`,{version:v.version});return h.write(`/api/accounting/vouchers/${v.id}/actions/post`,{version:a.version});};
 h.postAll=async()=>{const g=await h.generate();if(g.errors.length)throw Error(JSON.stringify(g));for(const v of (await h.vouchers()).filter(v=>v.status==='draft'))await h.post(v);return h.ok('GET',`/api/accounting/books/${h.book.id}/report`);};
 return h;
}
export const balance=(r,code)=>r.rows.find(x=>x.subjectCode===code)?.balanceCents||0;
