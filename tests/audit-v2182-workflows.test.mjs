import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {setup,day,key} from './helpers/audit-v2182.mjs';
import {fixture} from './helpers/open-api.mjs';
const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
const extract=(a,b)=>{const i=html.indexOf(a),j=html.indexOf(b,i);assert.ok(i>=0&&j>i);return html.slice(i,j);};
const esc=v=>String(v??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
test('P3-41 actual draft editor preserves existing lines and auxiliary values, saves by PUT with version, and cannot edit posted vouchers',async t=>{
 const h=await setup(t),c=await h.party(),subjects=await h.ok('GET',`/api/accounting/books/${h.book.id}/subjects`),original=await h.write(`/api/accounting/books/${h.book.id}/vouchers`,{date:day(),summary:'原摘要',lines:[{subjectCode:'1122',debitCents:100,summary:'原行',aux:{customerId:c.id,department:'业务部'}},{subjectCode:'4001',creditCents:100}]});
 let form;const lineHtml=[],nodes={'#mform':{insertAdjacentHTML(){}},'#glLines':{insertAdjacentHTML:(_,html)=>lineHtml.push(html)},'#glAddLine':{}};
 const edits=original.lines.map(l=>({...l,debitCents:l.debitCents*2,creditCents:l.creditCents*2}));
 const rows=edits.map(l=>({querySelector:s=>({value:s==='[data-gl-subject]'?l.subjectCode:s==='[data-gl-debit]'?l.debitCents/100:s==='[data-gl-credit]'?l.creditCents/100:l.summary||''}),querySelectorAll:()=>Object.entries(l.aux||{}).map(([k,v])=>({dataset:{glAux:k},value:v}))}));
 const ctx=vm.createContext({esc,db:{...(await h.data()),settings:{departments:['业务部']}},today:day,crypto:{randomUUID:key},formModal:x=>form=x,$:s=>nodes[s],$$:()=>rows,pmYuanCents:v=>Math.round(Number(v)*100),mutate:(method,url,b)=>h.ok(method,url,b)});
 vm.runInContext(extract('function glVoucherNew(','function glAuxText('),ctx);ctx.glVoucherNew(h.book,subjects,original);assert.equal(lineHtml.length,2);assert.match(lineHtml[0],new RegExp(`value="${c.id}" selected`));assert.match(lineHtml[0],/value="业务部" selected/);assert.equal(form.data.version,original.version);assert.equal(form.fields.find(f=>f.n==='kind').disabled,true);
 const edited=await form.onSubmit({date:day(),summary:'已修改'});assert.equal(edited.version,original.version+1);assert.equal(edited.status,'draft');assert.equal(edited.lines[0].debitCents,200);assert.equal(edited.lines[0].aux.customerId,c.id);assert.equal(edited.lines[0].summary,'原行');
 assert.equal((await h.admin('PUT',`/api/accounting/vouchers/${original.id}`,{date:day(),version:original.version,idempotencyKey:key(),lines:edits})).status,409);
 await h.post(edited);assert.equal((await h.admin('PUT',`/api/accounting/vouchers/${original.id}`,{date:day(),version:edited.version+2,idempotencyKey:key(),lines:edits})).status,400);
});

test('P3-43 default purchase request flow retains ordered multistage any/all approval and no-reason approve/withdraw actions',async t=>{
 const h=await setup(t,false),p=await h.product(),a=await h.user(['purchase.request.approve']),b=await h.user(['purchase.request.approve']),c=await h.user(['purchase.request.approve']);
 const steps=[{name:'主管会签',approvers:[a.username,b.username],mode:'all'},{name:'财务或签',approvers:[b.username,c.username],mode:'any'}];await h.ok('PUT','/api/purchase-request-flow',{steps});
 let r=await h.write('/api/purchase-requests',{purpose:'默认多节点',items:[{productId:p.id,qty:1}]});r=await h.write(`/api/purchase-requests/${r.id}/actions/submit`,{version:r.version});assert.equal(r.steps.length,2);
 const act=(action,token=h.token)=>h.ok('POST',`/api/purchase-requests/${r.id}/actions/${action}`,{version:r.version,idempotencyKey:key()},token);
 r=await act('withdraw');assert.equal(r.status,'撤回');r=await act('submit');r=await act('approve',a.token);assert.equal(r.current,0);r=await act('approve',b.token);assert.equal(r.current,1);r=await act('approve',c.token);assert.equal(r.status,'批准');
});

test('P3-45 batch UI uses the existing per-voucher permission and independent-review checks',async t=>{
 const h=await setup(t),auditor=await h.user(['gl.view','gl.audit']),poster=await h.user(['gl.view','gl.post']);
 const v=await h.write(`/api/accounting/books/${h.book.id}/vouchers`,{date:day(),lines:[{subjectCode:'1001',debitCents:100},{subjectCode:'4001',creditCents:100}]});
 await h.ok('PUT',`/api/accounting/books/${h.book.id}`,{version:h.book.version,idempotencyKey:key(),independentReview:true});
 assert.equal((await h.admin('POST',`/api/accounting/vouchers/${v.id}/actions/approve`,{version:v.version,idempotencyKey:key()})).status,403);
 const approved=await h.ok('POST',`/api/accounting/vouchers/${v.id}/actions/approve`,{version:v.version,idempotencyKey:key()},auditor.token);
 assert.equal((await h.admin('POST',`/api/accounting/vouchers/${v.id}/actions/post`,{version:approved.version,idempotencyKey:key()},auditor.token)).status,403);
 const posted=await h.ok('POST',`/api/accounting/vouchers/${v.id}/actions/post`,{version:approved.version,idempotencyKey:key()},poster.token);assert.equal(posted.status,'posted');
});

for(const platform of ['jd','pdd','douyin'])test(`P3-47 ${platform} original custom headers map explicitly and round-trip through real preview/commit without offline spreadsheet edits`,async t=>{
 const h=await setup(t,false),f=await fixture(h,{},platform),ctx=vm.createContext({Date,today:day});vm.runInContext(extract('function ecommerceSheetToRows(','let ecommerceImportRequest'),ctx);
 const names=['平台主单','行号','交易阶段','付款日期','货品编码','件数','成交单价','收款合计','客户姓名','电话','收货地','退款进度'];
 const columns=Object.fromEntries(['外部订单号','明细标识','订单状态','付款时间','商家SKU','数量','单价','订单实付金额','收货人','手机号','详细地址','售后状态'].map((k,i)=>[k,names[i]]));
 const profile={headerIndex:1,header:names,columns,values:{订单状态:{'PAID_WAITING':'待发货'},售后状态:{'NONE':'无售后'}}},sheet=[['原始导出说明'],names,['123456789012345678','987654321098765432','PAID_WAITING',day()+' 12:00:00',f.product.sku,2,'10.00','20.00','张三','13800000000','示例路1号','NONE']];
 const saved=JSON.parse(JSON.stringify(profile)),rows=ctx.ecommerceSheetToRows(sheet,platform,saved);assert.equal(rows[0]['外部订单号'],'123456789012345678');assert.equal(rows[0]._row,3);assert.equal(rows[0]['订单状态'],'待发货');assert.equal(rows[0]['单价'],'10.00');
 const batch=await h.ok('POST','/api/ecommerce/imports/preview',{platform,shopId:f.shop.id,fileName:'原始文件.xlsx',rows});assert.equal(batch.canCommit,true,JSON.stringify(batch));const result=await h.ok('POST',`/api/ecommerce/imports/${batch.id}/commit`,{confirmedCurrency:batch.currency});assert.equal(result.created,1);
 const sale=(await h.data()).sales.find(o=>o.ecommerce?.orderId==='123456789012345678')||(await h.data()).sales.at(-1);assert.equal(sale.items[0].qty,2);assert.equal(sale.items[0].price,10);assert.equal((await h.data()).products.find(x=>x.id===f.product.id).stock,500);
 assert.throws(()=>ctx.ecommerceSheetToRows(sheet,platform,{...saved,columns:{...columns,单价:'件数'}}),/同一源列/);
 assert.throws(()=>ctx.ecommerceSheetToRows([['说明'],['不同表头'],sheet[2]],platform,saved),/表头已变化/);
 const unknown=ctx.ecommerceSheetToRows([sheet[0],names,[...sheet[2].slice(0,2),'UNKNOWN',...sheet[2].slice(3)]],platform,saved);const bad=await h.ok('POST','/api/ecommerce/imports/preview',{platform,shopId:f.shop.id,rows:unknown});assert.equal(bad.canCommit,false);
});
