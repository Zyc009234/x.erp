import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import createI18n from '../src/vendor/i18n.js';
import {compare} from '../src/parcel-statement.js';

const read=file=>fs.readFileSync(new URL('../src/'+file,import.meta.url),'utf8');
const html=read('index.html');
const code=html.slice(html.indexOf('const statementLabels='),html.indexOf('async function forwarderStatement'));
for(const lang of ['zh-CN','zh-TW','en','es'])test('Statement UI and workbook preserve raw values: '+lang,async()=>{
  const catalog=lang==='zh-CN'?{}:JSON.parse(read('vendor/i18n-'+lang+'.json'));
  const engine=createI18n({catalogs:{[lang]:catalog}});
  await engine.setLanguage(lang,{persist:false});
  const keys=['待匹配','批次不符','重复匹配','人工匹配','单价差异','金额或币种待核','实收待核','实收件数差异',
    ...['重量','体积','件数','计费量','金额'].flatMap(k=>[k+'待核',k+'差异'])];
  for(const k of keys)assert.equal(engine.text(k),lang==='zh-CN'?k:catalog[k]);
  if(lang==='es')assert.equal(engine.text('待匹配'),'Pendiente de vinculación');
  if(lang==='es')assert.deepEqual(keys.slice(8).map(k=>engine.text(k)),
    ['peso','volumen','cantidad de bultos','cantidad facturable','importe'].flatMap(k=>['Pendiente de revisión: '+k,'Diferencia de '+k]));
  engine.setBusinessValues(['待匹配','金额差异','已确认','待签收']);
  const batch={id:'B',code:'X'},ps=[{id:'p',trackingNo:'A',totalPieces:1,status:'待签收',supplierName:'待匹配',
    boxes:[{id:'box',seq:1,original:{kg:1.25,cbm:0.01},checks:[]}]}];
  const input={reference:'已确认',sheet:'待匹配',headers:['运单号','重量','总费用','状态'],numbers:[2,3,4],
    rows:[['A','9','900.00','待匹配'],['unknown'],['excluded']],excluded:{2:'金额差异'},map:{tracking:0,kg:1,amount:2},
    rule:{level:'parcel',basis:'kg',price:10,precision:2,minimum:0,rounding:'nearest',currency:'USD',mode:'air',carrierId:'carrier',kgTol:0,cbmTol:0,amountTol:0}};
  const result=compare(batch,ps,input,msg=>assert.fail(msg));
  const v={input,result,batchId:'B',confirmed:{note:'已确认',amount:900}},before=JSON.stringify(v);
  const render=vm.runInNewContext(code+';statementExport',{XerpI18n:engine,db:{parcelFees:[{batchId:'B',posted:true,paid:true}]}});
  const report=render(v),delta=report['差异清单'],summary=report['单票汇总'][1],batchRows=report['批次汇总'];
  const tr=k=>engine.text(k,{protect:false});
  assert.equal(summary[4],'待匹配');
  assert.equal(summary[6],tr('待签收'));
  assert.equal(summary[10],tr('待核'));
  assert.ok(delta[1].at(-1).includes(tr('金额差异')));
  assert.ok(delta[2].at(-1).includes(tr('待匹配')));
  assert.equal(delta[3].at(-1),tr('排除原因')+' 金额差异');
  assert.equal(batchRows[1].at(-2),'已确认');
  assert.equal(batchRows[1].at(-1),({en:'Confirmed',es:'Confirmado','zh-CN':'已确认','zh-TW':'已確認'})[lang]);
  assert.equal(batchRows[5].at(-1),lang==='es'?'Pagado':tr('已付'));
  assert.deepEqual(Array.from(report['原始账单'],row=>Array.from(row).slice(1)),[input.headers,...input.rows]);
  assert.equal(delta[1][21],900);
  assert.equal(JSON.stringify(v),before);
});
