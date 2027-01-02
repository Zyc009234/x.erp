'use strict';
// Keep workbook bytes in a disposable worker. Never return the archive or attachments.
const MiB=1024*1024;
function requireLimit(ok,code='format'){
  if(!ok)throw Error(code);
}
function directory(bytes){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const u16=i=>view.getUint16(i,true),u32=i=>view.getUint32(i,true);
  let end=bytes.length-22;
  const floor=Math.max(0,end-65535);
  while(end>=floor&&(u32(end)!==0x06054b50||end+22+u16(end+20)!==bytes.length))end--;
  requireLimit(end>=floor&&!u16(end+4)&&!u16(end+6));
  const count=u16(end+10);
  let pos=u32(end+16),expanded=0;
  requireLimit(count<=8192&&pos+u32(end+12)===end,'expanded');
  const entries=new Map(),decoder=new TextDecoder();
  for(let i=0;i<count;i++){
    requireLimit(pos+46<=end&&u32(pos)===0x02014b50);
    const method=u16(pos+10),size=u32(pos+24),packed=u32(pos+20),local=u32(pos+42);
    const name=decoder.decode(bytes.subarray(pos+46,pos+46+u16(pos+28)));
    expanded+=size;
    requireLimit(expanded<=128*MiB,'expanded');
    requireLimit(!(u16(pos+8)&1)&&local+30<=u32(end+16)&&u32(local)===0x04034b50);
    const start=local+30+u16(local+26)+u16(local+28);
    requireLimit(start+packed<=u32(end+16)&&!entries.has(name));
    entries.set(name,{method,size,content:bytes.subarray(start,start+packed)});
    pos+=46+u16(pos+28)+u16(pos+30)+u16(pos+32);
  }
  requireLimit(pos===end&&entries.has('xl/workbook.xml'));
  return entries;
}
async function unpack({method,size,content}){
  if(method===0){requireLimit(size===content.length);return content;}
  requireLimit(method===8);
  const stream=new Blob([content]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader=stream.getReader(),out=new Uint8Array(size);
  let offset=0;
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      requireLimit(offset+value.length<=size,'expanded');
      out.set(value,offset);
      offset+=value.length;
    }
  }finally{await reader.cancel();}
  requireLimit(offset===size);
  return out;
}
async function compactWorkbook(X,bytes,index){
  const entries=directory(bytes);
  const archive=X.CFB.utils.cfb_new();
  let retained=0;
  // SheetJS resolves workbook relationships and parses only the requested sheet.
  // The discovery pass needs no worksheet contents. Skip images, embedded objects,
  // scripts, external links and worksheet relationship files on both passes.
  for(const [name,entry] of entries){
    const metadata=['[Content_Types].xml','_rels/.rels','xl/workbook.xml','xl/_rels/workbook.xml.rels'].includes(name);
    const tabular=/^xl\/(?:worksheets\/[^/]+|sharedStrings|metadata|styles|theme\/theme\d+)\.xml$/i.test(name);
    if(!metadata&&(index==null||!tabular))continue;
    retained+=entry.size;
    requireLimit(entry.size<=(metadata?2:24)*MiB&&retained<=48*MiB,'expanded');
    X.CFB.utils.cfb_add(archive,name,await unpack(entry));
  }
  return archive;
}
async function readExcel(X,file,index){
  requireLimit(file.size<=32*MiB,'size');
  const bytes=new Uint8Array(await file.arrayBuffer());
  const zip=bytes[0]===80&&bytes[1]===75;
  requireLimit(zip||(/\.xls$/i.test(file.name)&&bytes[0]===208&&bytes[1]===207));
  const buf=zip?await compactWorkbook(X,bytes,index):bytes;
  const options={type:'array',cellHTML:false,bookVBA:false,bookDeps:false,cellNF:true,cellFormula:true};
  const parse=opts=>zip?X.parse_zip(buf,opts):X.read(buf,opts);
  const names=parse({...options,bookSheets:true}).SheetNames;
  requireLimit(names?.length&&names.length<=50,'sheets');
  if(index==null)return names;
  requireLimit(Number.isInteger(index)&&index>=0&&index<names.length);
  const ws=parse({...options,sheets:index,sheetRows:1051}).Sheets[names[index]];
  requireLimit(ws?.['!ref'],'empty');
  const range=X.utils.decode_range(ws['!fullref']||ws['!ref']);
  requireLimit(range.e.c<80&&range.e.r<1050,'rows');
  const out=[];
  let chars=0;
  for(let i=0;i<=range.e.r;i++){
    const row=[];
    for(let j=0;j<=range.e.c;j++){
      const cell=ws[X.utils.encode_cell({r:i,c:j})];
      requireLimit(!(cell?.t==='e'||cell?.f&&cell.v==null),'formula');
      const value=cell?.v==null?'':cell.t==='n'&&/^0{2,}$/.test(cell.z||'')?cell.w:String(cell.v);
      chars+=value.length;
      requireLimit(value.length<=500&&chars<=1500000,'text');
      row.push(value);
    }
    out.push(row);
  }
  return out;
}
if(typeof module!=='undefined')module.exports={readExcel,directory};
else{
  importScripts('xlsx.full.min.js');
  self.onmessage=async({data})=>{
    try{self.postMessage({result:await readExcel(self.XLSX,data.file,data.index)});}
    catch(e){self.postMessage({error:e.message||'format'});}
  };
}
