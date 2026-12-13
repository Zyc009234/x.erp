// Offline, read-only audit. Never import the app or open the live SQLite database.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export function inspectBackup(backup) {
  const data = backup?.data;
  if (backup?.app !== 'XERP' || !data || !Array.isArray(data.products) || !Array.isArray(data.sales))
    throw Error('需要系统导出的完整 JSON 备份');
  const findings = [];
  const index = col => new Map((data[col] || []).map(o=>[o.id,o]));
  const note = (col,o,reason) => findings.push({col,id:o.id,no:o.no,reason});
  const docs=index('grainDocs'), stock=index('stockDocs'), products=index('products');
  const occupied=new Set(), returns=new Map();
  for(const [col,rows] of Object.entries(data)){
    if(!Array.isArray(rows))continue;
    const ids=new Set();
    for(const x of rows){
      if(x.id&&ids.has(x.id))note(col,x,'重复 ID');
      if(x.id)ids.add(x.id);
    }
  }
  for(const col of ['grainSettlements','dryingSettlements','grainTransports']){
    for(const o of data[col]||[]){
      if(o.status==='已作废')continue;
      const expected=Math.round(((o.totalAmount??o.totalFee??0)-(o.prepaidAmount||0)-(o.paid||0))*100);
      if(expected<0||o.status==='已结算'&&expected!==0||o.remainingAmount!=null&&expected!==Math.round(o.remainingAmount*100))
        note(col,o,'核对预付、累计实付、结算状态及余额');
      if(col!=='grainSettlements')continue;
      if(o.settlementDifference)note(col,o,'核对汇总结算和来源核销差额');
      for(const id of new Set(o.docIds||[])){
        const d=docs.get(id),key=o.dir+':'+id;
        if(occupied.has(key))note(col,o,'同方向重复结算来源');
        occupied.add(key);
        if(d?.status!=='正常'||d.approval?.state&&d.approval.state!=='approved'||d.stockDocId&&stock.get(d.stockDocId)?.status!=='正常')note(col,o,'过磅来源失效或尚未审批');
        else if(o.status==='已结算'&&o.dir===d.dir&&Math.abs(d.totalAmount-d.paid)>.005)note(col,o,'已结清但来源金额与实际收付不同');
      }
    }
  }
  for(const r of data.grainReturns||[])if(r.status!=='已作废'){
    const q=(returns.get(r.outDocId)||0)+Number(r.returnWeight);
    returns.set(r.outDocId,q);
    if(!docs.has(r.outDocId)||q>docs.get(r.outDocId).netWeight+0.0005)note('grainReturns',r,'缺少原出库或累计退货超量');
  }
  for(const o of data.outsourceOrders||[]){
    if(o.receiptDocId&&o.materials?.length&&!o.issueDocId)note('outsourceOrders',o,'有入库但缺少发料');
    if(o.issueDocId||o.receiptDocId)note('outsourceOrders',o,'抽核发料成本、加工费、入库单价和在制品凭证');
  }
  for(const col of ['sales','purchases','salesReturns','purchaseReturns','stockDocs','purchaseRequests','quotations'])
    for(const o of data[col]||[]){
      if(['sales','salesReturns','quotations'].includes(col)&&!o.currency)note(col,o,'未标销售币种');
      if(o.items?.some(l=>l.productId&&!products.has(l.productId)))note(col,o,'明细商品缺失');
      if(o.status==='已驳回'&&(o.received||o.deposit))note(col,o,'驳回后仍有收款或定金');
    }
  for(const col of ['finance','partyPayments'])for(const o of data[col]||[]){
    if(!o.currency&&(o.partyType==='customer'||['销售收款','销售退款','销售定金','客户预收款'].includes(o.category)))note(col,o,'未标收款币种');
    if(!o.creatorId&&!o.operatorId&&o.operator)note(col,o,'历史经办人仅有姓名');
  }
  for(const o of data.glEvents||[])if(!o.snapshot?.eventCurrency||o.snapshot?.reviewCurrency)note('glEvents',o,'复核原币和汇率快照');
  for(const o of data.glMappings||[])if(o.status==='error')note('glMappings',o,'凭证生成异常，请比对旧草稿与已过账凭证');
  for(const o of data.payrolls||[])if(o.needsRegenerate)note('payrolls',o,'确认工资来源版本');
  for(const o of backup.roles||[]){
    const perms=typeof o.perms==='string'?JSON.parse(o.perms):o.perms||[];
    if(perms.includes('purchase.request')&&!perms.includes('purchase.request.approve'))note('roles',o,'仅有申请权限，核对是否需要审批');
  }
  for(const p of products.values())if(p.category&&p.category.split('/').some(n=>!n.trim()||n.length>40||/[\x00-\x1f]/.test(n)))note('products',p,'历史分类需核对');
  return {version:backup.version,count:findings.length,findings};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    if(process.argv.length!==3)throw Error();
    console.log(JSON.stringify(inspectBackup(JSON.parse(readFileSync(process.argv[2],'utf8'))),null,2));
  }catch{
    console.error('请使用 node tools/audit-v2208.mjs 本地备份.json，核对文件格式及读取权限');
    process.exitCode=1;
  }
}
