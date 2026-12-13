import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
const source=fs.readFileSync(new URL('../android-scanner/src/com/xerp/scanner/StocktakeTab.java',import.meta.url),'utf8');
function method(signature){const start=source.indexOf(signature);assert.ok(start>=0);let depth=0,end=source.indexOf('{',start);for(;end<source.length;end++){if(source[end]==='{')depth++;if(source[end]==='}'&&!--depth && source[end]==='}')break;}return source.slice(start,end+1);}
test('P2-12 actual stocktake Java methods freeze new scans, snapshot target, retain failed drafts and ignore switched-account callbacks',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'xerp-stocktake-regression-'));
 try{
 const java=`import java.util.*; import java.util.concurrent.*; import com.xerp.scanner.MoveSubmission;
public class SyncHarness {
 static void check(boolean b){if(!b)throw new AssertionError();}
 static class JSONObject {static final Object NULL=new Object();Map<String,Object> v=new LinkedHashMap<>();JSONObject(){}JSONObject(String s){}JSONObject put(String k,Object x){v.put(k,x);return this;}public String toString(){return v.toString();}}
 static class JSONArray {List<Object> v=new ArrayList<>();void put(Object x){v.add(x);}public String toString(){return v.toString();}}
 static class Models {static class CheckLine {Double counted; String productId="p";}static class CheckDoc {int version;String id="A";List<CheckLine> lines=List.of(new CheckLine());}static class Product{String id="p",name="产品";boolean dec=true;}static class Unit{String name="箱";}static class BarcodeMatch{Product product=new Product();Unit unit=null;double rate(){return 1;}}}
 static class Ui {static void toast(Object a,String s){}}
 static class ApiClient {static volatile CountDownLatch entered,release;static volatile boolean fail;static String url,payload;static void reset(){entered=new CountDownLatch(1);release=new CountDownLatch(1);}static void request(String m,String u,String t,JSONObject b)throws Exception{url=u;entered.countDown();if(!release.await(4,TimeUnit.SECONDS))throw new Exception("timeout");if(fail)throw new Exception("network");}static String friendlyError(Exception e){return e.toString();}}
 static class Store {String server="http://local",token="token-a",companyCode="a";String deleted;void deleteDraft(String id){deleted=id;}}
 static class Scanner {void feedbackOk(){}}
 static class Tts {void speakCountAdd(String a,String b,double c,double d){}}
 class Act {Scanner scanner=new Scanner();Tts tts=null;Queue<Runnable> queue=new ConcurrentLinkedQueue<>();void runOnUiThread(Runnable r){queue.add(r);}void refreshData(Runnable r){refreshed=true;r.run();}}
 class UndoStep{UndoStep(String p,Double n,boolean a){}}
 MoveSubmission submission=new MoveSubmission();Store store=new Store();Act act=new Act();Models.CheckDoc activeDoc=new Models.CheckDoc();Map<String,Double> countedMap=new LinkedHashMap<>();Set<String> addedIds=new HashSet<>();List<UndoStep> undoStack=new ArrayList<>();String currentPid,lastActionText;Object root=new Object();boolean frozen,refreshed;
 boolean hasLine(String p){return true;}void ensureLineExists(String p){}void renderAll(){}void freezeControls(Object v){frozen=true;}void restoreControls(){frozen=false;}void saveDraftNow(){throw new AssertionError("scan altered in-flight draft");}
 ${method('    private void performSync(boolean post)')}
 ${method('    private void applyMatchedScan(')}
 void callback()throws Exception {long end=System.currentTimeMillis()+4000;while(act.queue.isEmpty()&&System.currentTimeMillis()<end)Thread.sleep(5);check(!act.queue.isEmpty());act.queue.remove().run();}
 public static void main(String[] args)throws Exception{
  SyncHarness h=new SyncHarness();h.countedMap.put("p",1.0);ApiClient.reset();h.performSync(false);check(ApiClient.entered.await(3,TimeUnit.SECONDS));check(h.frozen&&h.submission.isPending());h.applyMatchedScan(new Models.BarcodeMatch(),1,"scan");check(h.countedMap.get("p")==1);ApiClient.release.countDown();h.callback();check(!h.frozen&&!h.submission.isPending()&&"A".equals(h.store.deleted)&&h.refreshed);check(ApiClient.url.endsWith("/A"));
  h.store.deleted=null;h.refreshed=false;ApiClient.reset();ApiClient.fail=true;h.performSync(false);check(ApiClient.entered.await(3,TimeUnit.SECONDS));ApiClient.release.countDown();h.callback();check(!h.frozen&&!h.submission.isPending()&&h.store.deleted==null&&!h.refreshed);
  ApiClient.fail=false;ApiClient.reset();h.performSync(false);check(ApiClient.entered.await(3,TimeUnit.SECONDS));h.submission.invalidate();h.store.companyCode="b";h.store.token="token-b";h.activeDoc.id="B";ApiClient.release.countDown();h.callback();check(h.store.deleted==null&&!h.refreshed);check(ApiClient.url.endsWith("/A"));
 }
}`;
 fs.writeFileSync(path.join(dir,'SyncHarness.java'),java);
 const bin=n=>process.env.XERP_JAVA_HOME?path.join(process.env.XERP_JAVA_HOME,'bin',n):n;
 const compile=spawnSync(bin('javac'),['-encoding','UTF-8','-d',dir,path.resolve(import.meta.dirname,'../android-scanner/src/com/xerp/scanner/MoveSubmission.java'),path.join(dir,'SyncHarness.java')],{encoding:'utf8'});assert.equal(compile.status,0,compile.stdout+compile.stderr);
 const run=spawnSync(bin('java'),['-cp',dir,'SyncHarness'],{encoding:'utf8',timeout:15000});assert.equal(run.status,0,run.stdout+run.stderr);
 assert.match(source,/if \(submission\.isPending\(\)\).*盘点提交中/);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
