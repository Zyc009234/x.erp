import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {spawn} from 'node:child_process';
import {once,EventEmitter} from 'node:events';
import {freePort,root} from './helpers/open-api.mjs';
const source=fs.readFileSync(path.join(root,'src/server.js'),'utf8');
const forwarding=source.slice(source.indexOf('const tunnelRequests=new Map();'),source.indexOf('function cloudTunnelStop()'));
const listen=async server=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));return server.address().port;};

test('P2-30 actual tunnel streams a file larger than 25MiB and rejects truncated responses',async t=>{
 const size=26*1024*1024+3,chunk=Buffer.alloc(65536,97);
 const origin=http.createServer((req,res)=>{
  if(req.method==='POST'){
    const hash=crypto.createHash('sha256');req.on('data',b=>hash.update(b));
    req.on('end',()=>res.end(hash.digest('hex')));return;
  }
  if(req.url==='/broken'){res.writeHead(200,{'content-length':1000});res.write('partial');setImmediate(()=>res.destroy());return;}
  res.writeHead(200,{'content-type':'application/octet-stream','content-length':size});let left=size;
  const write=()=>{while(left){const b=chunk.subarray(0,Math.min(left,chunk.length));left-=b.length;if(!res.write(b)){res.once('drain',write);return;}}res.end();};write();
 });const originPort=await listen(origin);
 const account={id:'audit-account',slug:'preview',expires:Math.floor(Date.now()/1000)+3600};
 const master=http.createServer((req,res)=>{req.resume();res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(account));});const masterPort=await listen(master),port=await freePort();
 let logs='';const child=spawn(process.execPath,[path.join(root,'cloud/tunnel.js')],{env:{...process.env,TUNNEL_PORT:String(port),TUNNEL_DOMAIN:'audit.invalid',CLOUD_API_ORIGIN:'http://127.0.0.1:'+masterPort,TUNNEL_INTERNAL_KEY:'a'.repeat(64)},stdio:['ignore','pipe','pipe']});child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);
 let ws;const ctx=vm.createContext({http,Buffer,zlib,config:{port:originPort},setTimeout,clearTimeout,Map});vm.runInContext(forwarding,ctx);
 t.after(async()=>{ws?.close();for(const s of [origin,master]){s.closeAllConnections();s.close();}if(child.exitCode===null){child.kill();await once(child,'exit');}});
 for(let n=0;n<100;n++){try{if((await fetch('http://127.0.0.1:'+port+'/api/ping')).ok)break;}catch{}if(n===99)throw Error(logs);await new Promise(r=>setTimeout(r,25));}
 ws=new WebSocket('ws://127.0.0.1:'+port+'/tunnel?device=test&secret=test');await once(ws,'open');let requests=0;
 ws.addEventListener('message',ev=>{const msg=JSON.parse(ev.data);if(msg.type==='req'){requests++;assert.equal(msg.stream,true);ctx.tunnelForward(msg,ws);}});
 const download=url=>new Promise((resolve,reject)=>{
  const r=http.get({host:'127.0.0.1',port,path:url,headers:{host:'preview.audit.invalid'},timeout:5000},res=>{let bytes=0;const hash=crypto.createHash('sha256');res.on('data',b=>{bytes+=b.length;hash.update(b);});res.on('end',()=>resolve({status:res.statusCode,bytes,hash:hash.digest('hex')}));res.on('error',reject);});r.on('error',reject);r.on('timeout',()=>r.destroy(Error('download timeout')));
 });
 const out=await download('/large');const hash=crypto.createHash('sha256');for(let n=0;n<26*16;n++)hash.update(chunk);hash.update(chunk.subarray(0,3));
 assert.equal(out.status,200);assert.equal(out.bytes,size);assert.equal(out.hash,hash.digest('hex'));assert.equal(requests,1);
 await assert.rejects(download('/broken'));
 const upload=(path,body)=>new Promise((resolve,reject)=>{
  const req=http.request({method:'POST',host:'127.0.0.1',port,path,headers:{host:'preview.audit.invalid','content-type':'application/json','content-length':Buffer.byteLength(body)},timeout:15000},res=>{
   let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve([res.statusCode,text]));
  });req.on('error',reject);req.on('timeout',()=>req.destroy(Error('upload timeout')));req.end(body);
 });
 const data=Buffer.alloc(20*1024*1024,97).toString('base64');
 for(const [path,body] of [['/api/contracts/id/files',JSON.stringify({data})],['/api/document-files/contracts/id',JSON.stringify({files:[{data},{data:Buffer.alloc(10*1024*1024).toString('base64')}]})]]){
   assert.deepEqual(await upload(path,body),[200,crypto.createHash('sha256').update(body).digest('hex')]);
 }
 assert.equal((await upload('/api/other',data))[0],413);
 // A new NAS paired with an old gateway gets an immediate, explicit error for an oversized response.
 const legacy=await new Promise(resolve=>ctx.tunnelForward({id:'legacy',path:'/large',headers:{}},{readyState:1,bufferedAmount:0,send:text=>resolve(JSON.parse(text))}));assert.equal(legacy.status,413);assert.match(Buffer.from(legacy.body,'base64').toString(),/升级网关/);
});

test('P2-30 both gateway implementations reject cross-socket or out-of-order chunks without hanging',()=>{
 for(const file of ['cloud/server.js','cloud/tunnel.js']){
  const text=fs.readFileSync(path.join(root,file),'utf8'),code=text.slice(text.indexOf('function tunnelStreamResponse('),text.indexOf('async function remoteProxy('));
  const socket={resume(){},pause(){}},pending=new Map(),messages=[];
  class Response extends EventEmitter{headersSent=false;writeHead(){this.headersSent=true;}write(){return true;}end(){this.ended=true;}destroy(){this.destroyed=true;}}
  const res=new Response();pending.set('x',{socket,res});const ctx=vm.createContext({tunnelPending:pending,Buffer,setTimeout,clearTimeout,wsSend:(_,msg)=>messages.push(msg)});vm.runInContext(code,ctx);
  ctx.tunnelStreamResponse({}, {id:'x',type:'res-start',status:200});assert.equal(res.headersSent,false);
  ctx.tunnelStreamResponse(socket,{id:'x',type:'res-start',status:200});ctx.tunnelStreamResponse(socket,{id:'x',type:'res-chunk',seq:2,body:'YQ=='});
  assert.equal(pending.size,0);assert.equal(res.destroyed,true);assert.equal(messages[0].type,'cancel');
 }
});
