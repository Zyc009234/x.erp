import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setup,day,key} from './helpers/audit-v2182.mjs';
test('P2-39 binary archive restore validates GL balances, period and subjects before committing and preserves current data on failure',async t=>{
 const h=await setup(t),v=await h.write(`/api/accounting/books/${h.book.id}/vouchers`,{date:day(),lines:[{subjectCode:'1001',debitCents:100},{subjectCode:'4001',creditCents:100}]});
 const response=await fetch(h.base+'/api/backup/archive',{headers:{Authorization:'Bearer '+h.token}});assert.equal(response.status,200);const bytes=Buffer.from(await response.arrayBuffer());
 const fresh=await h.product({name:'恢复前新增，失败必须保留'});
 for(const defect of ['imbalance','period','subject']){
  const file=path.join(h.dir,'bad-'+key()+'.db');fs.writeFileSync(file,bytes);const db=new DatabaseSync(file);
  const row=db.prepare("SELECT data FROM docs WHERE col='glVouchers' AND id=?").get(v.id),bad=JSON.parse(row.data);
  if(defect==='imbalance')bad.lines[0].debitCents=101;if(defect==='period')bad.periodId='missing';if(defect==='subject')bad.lines[0].subjectCode='missing';
  db.prepare("UPDATE docs SET data=? WHERE col='glVouchers' AND id=?").run(JSON.stringify(bad),v.id);db.close();
  const r=await fetch(h.base+'/api/restore/archive',{method:'POST',headers:{Authorization:'Bearer '+h.token,'Content-Type':'application/octet-stream'},body:fs.readFileSync(file)});assert.equal(r.status,400,await r.text());
  assert.ok((await h.data()).products.some(x=>x.id===fresh.id));assert.equal((await h.vouchers())[0].lines[0].debitCents,100);
 }
});
