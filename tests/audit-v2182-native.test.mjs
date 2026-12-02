import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('P1-09 actual Java scanner state retains retry identity and isolates success/account/cart changes',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'xerp-audit-native-'));
 try{
  const body=`import com.xerp.scanner.MoveSubmission;
public class RetryHarness {
 static void check(boolean b){if(!b)throw new AssertionError();}
 public static void main(String[] args){
  MoveSubmission s=new MoveSubmission();
  MoveSubmission.Ticket a=s.begin("url","account-a","qty:2");check(s.begin("url","account-a","qty:2")==null);
  check(s.finish(a));MoveSubmission.Ticket retry=s.begin("url","account-a","qty:2");check(a.idempotencyKey.equals(retry.idempotencyKey));
  check(s.succeeded(retry));MoveSubmission.Ticket next=s.begin("url","account-a","qty:2");check(!a.idempotencyKey.equals(next.idempotencyKey));
  s.invalidate();MoveSubmission.Ticket other=s.begin("url","account-b","qty:2");check(!other.idempotencyKey.equals(next.idempotencyKey));check(!s.finish(next));check(s.isPending());
  check(s.finish(other));MoveSubmission.Ticket changed=s.begin("url","account-b","qty:3");check(!other.idempotencyKey.equals(changed.idempotencyKey));
 }
}`;
  fs.writeFileSync(path.join(dir,'RetryHarness.java'),body);
  const bin=name=>process.env.XERP_JAVA_HOME?path.join(process.env.XERP_JAVA_HOME,'bin',name):name;
  const compile=spawnSync(bin('javac'),['-encoding','UTF-8','-d',dir,path.resolve(import.meta.dirname,'../android-scanner/src/com/xerp/scanner/MoveSubmission.java'),path.join(dir,'RetryHarness.java')],{encoding:'utf8'});assert.equal(compile.status,0,compile.stdout+compile.stderr);
  const run=spawnSync(bin('java'),['-cp',dir,'RetryHarness'],{encoding:'utf8'});assert.equal(run.status,0,run.stdout+run.stderr);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
