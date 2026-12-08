/* x.erp local presentation translations. No business data or API values are translated. */
(function(root,factory){
  if(typeof module==='object'&&module.exports)module.exports=factory;
  else {
    const script=root.document.currentScript;
    const url=new URL('i18n-en.json',script?.src||root.location.href).href;
    root.XerpI18n=factory({document:root.document,storage:root.localStorage,
      loadCatalog:async()=>{const r=await root.fetch(url,{cache:'no-cache'});if(!r.ok)throw Error('English translations could not be loaded.');return r.json();}});
  }
})(typeof globalThis==='object'?globalThis:this,function createI18n(options={}){
  const doc=options.document,storage=options.storage,records=new WeakMap(),attributes=new WeakMap();
  const attrs=['title','placeholder','aria-label','data-label','alt'];
  let dictionary=options.catalog||null,trie,pendingLoad,observer,scheduled=false,business=new Set(),businessList=[];
  let language='zh-CN';
  try{language=JSON.parse(storage?.getItem('erp_prefs')||'{}').language==='en'?'en':'zh-CN';}catch{}
  const hasHan=s=>/[\u4e00-\u9fff]/.test(s);
  function wordText(word){
    if(Object.hasOwn(dictionary,word))return dictionary[word];
    // Some UI labels are assembled from two Chinese constants. Match those pieces
    // without changing the underlying enum values or requiring a duplicate key.
    if(!trie){trie={};for(const [key,value]of Object.entries(dictionary)){let branch=trie;for(const c of key)branch=branch[c]||(branch[c]={});branch.value=value;}}
    const result=[];let unmatched='';
    for(let i=0;i<word.length;){let branch=trie,best,end=i;for(let j=i;j<word.length&&branch[word[j]];j++){branch=branch[word[j]];if(branch.value){best=branch.value;end=j+1;}}
      if(best){if(unmatched){result.push(unmatched);unmatched='';}result.push(best);i=end;}else unmatched+=word[i++];
    }
    if(unmatched)result.push(unmatched);return result.join(' ');
  }
  function setBusinessValues(values){business=new Set((values||[]).filter(v=>typeof v==='string'&&v.length>1&&v.length<=20000));businessList=[...business].filter(v=>hasHan(v)).sort((a,b)=>b.length-a.length);}
  function text(value,{protect=true}={}){
    const s=String(value??'');if(language!=='en'||!dictionary||!hasHan(s))return s;
    const trim=s.trim();if(protect&&business.has(trim))return s;
    if(Object.hasOwn(dictionary,trim))return s.replace(trim,dictionary[trim]);
    // Placeholders keep names/remarks intact even when surrounded by translated labels.
    const kept=[];let input=s;
    if(protect)for(const value of businessList){if(input.includes(value)){
      input=input.replace(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'g'),(matched,index)=>{
        const before=input.slice(0,index).match(/[\u4e00-\u9fff]+$/)?.[0]||'',after=input.slice(index+matched.length).match(/^[\u4e00-\u9fff]+/)?.[0]||'';
        if((before||after)&&Object.hasOwn(dictionary,before+matched+after))return matched;
        const key='\uE000'+kept.length+'\uE001';kept.push(matched);return key;
      });
    }}
    input=input.replace(/[\u4e00-\u9fff]+/g,word=>' '+wordText(word)+' ')
      .replace(/[ \t]{2,}/g,' ').replace(/ +([，。；：？！、])/g,'$1')
      .replace(/，/g,', ').replace(/。/g,'. ').replace(/；/g,'; ').replace(/：/g,': ').replace(/？/g,'?').replace(/！/g,'!').replace(/、/g,', ');
    return input.replace(/\uE000(\d+)\uE001/g,(_,i)=>kept[+i]).trim();
  }
  function ignore(el,attr=false){return !!el?.closest?.((attr?'script,style,code,pre,[data-i18n-user],[translate="no"]':'script,style,textarea,input,code,pre,#avatar,.avatar,[data-i18n-user],[translate="no"],[contenteditable="true"]'));}
  function translateNode(node){
    if(ignore(node.parentElement))return;
    const now=node.nodeValue||'',old=records.get(node);
    if(language!=='en'){
      if(old&&now===old.translated)node.nodeValue=old.original;
      records.delete(node);return;
    }
    if(old&&now===old.translated)return;
    const uiOnly=node.parentElement?.closest?.('button,th,.nav-label,.nav-group,.field>span,.page-head h1,.card-head h3,.dd-head');
    const translated=text(now,{protect:!uiOnly});if(now===translated)return;
    const parent=node.parentElement;
    // An option without value takes its value from its text: preserve its API code first.
    if(parent?.tagName==='OPTION'&&!parent.hasAttribute('value'))parent.setAttribute('value',parent.value??now);
    records.set(node,{original:now,translated});node.nodeValue=translated;
  }
  function translateAttributes(el){
    if(ignore(el,true))return;
    let map=attributes.get(el);if(!map){map={};attributes.set(el,map);}
    for(const name of attrs){
      const current=el.getAttribute(name),old=map[name];if(current==null)continue;
      if(language!=='en'){if(old&&current===old.translated)el.setAttribute(name,old.original);delete map[name];continue;}
      if(old&&current===old.translated)continue;
      const translated=text(current);if(current!==translated){map[name]={original:current,translated};el.setAttribute(name,translated);}
    }
  }
  function translateRoot(root=doc?.body){
    if(!root||!doc)return;
    if(root.nodeType===3){translateNode(root);return;}
    translateAttributes(root);
    for(const el of root.querySelectorAll?.('*')||[])translateAttributes(el);
    const walker=doc.createTreeWalker(root,4);for(let node=walker.nextNode();node;node=walker.nextNode())translateNode(node);
    if(doc.documentElement)doc.documentElement.lang=language==='en'?'en':'zh-CN';
  }
  const queued=new Set();
  function schedule(root){
    if(!root)return;queued.add(root.nodeType===3?root.parentElement:root);if(scheduled)return;scheduled=true;
    (options.queueMicrotask||globalThis.queueMicrotask)(()=>{scheduled=false;const roots=[...queued];queued.clear();for(const r of roots)if(r?.isConnected!==false)translateRoot(r);});
  }
  function observe(){
    const Observer=options.MutationObserver||globalThis.MutationObserver;
    if(observer||!doc?.body||!Observer)return;
    observer=new Observer(changes=>{
      if(language!=='en')return;
      for(const change of changes){
        if(change.type==='childList')for(const node of change.addedNodes)schedule(node);
        else schedule(change.target);
      }
    });
    observer.observe(doc.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:attrs});
  }
  async function load(){
    if(dictionary)return dictionary;
    if(!pendingLoad)pendingLoad=Promise.resolve().then(()=>options.loadCatalog()).then(v=>{if(!v||typeof v!=='object'||Array.isArray(v))throw Error('Invalid English translation catalog.');dictionary=v;return v;}).catch(e=>{pendingLoad=null;throw e;});
    return pendingLoad;
  }
  async function setLanguage(next,{persist=true}={}){
    if(!['zh-CN','en'].includes(next))throw Error('Unsupported language');
    if(next==='en')await load(); // A failed load must not save an unusable preference.
    language=next;
    if(persist)try{const prefs=JSON.parse(storage?.getItem('erp_prefs')||'{}');prefs.language=language;storage?.setItem('erp_prefs',JSON.stringify(prefs));}catch{}
    translateRoot();observe();return language;
  }
  function translateHTML(html){
    if(language!=='en'||!dictionary)return html;
    const Parser=options.DOMParser||globalThis.DOMParser;if(!Parser)return html;
    const parsed=new Parser().parseFromString(html,'text/html');
    // Use a local tree walker for the detached print document; source data stays untouched.
    for(const el of parsed.querySelectorAll('*')){
      if(ignore(el,true))continue;for(const attr of attrs)if(el.hasAttribute(attr))el.setAttribute(attr,text(el.getAttribute(attr)));
    }
    const walker=parsed.createTreeWalker(parsed.documentElement,4);
    for(let node=walker.nextNode();node;node=walker.nextNode())if(!ignore(node.parentElement))node.nodeValue=text(node.nodeValue);
    parsed.documentElement.lang='en';return '<!doctype html>'+parsed.documentElement.outerHTML;
  }
  function translateChart(cfg){
    if(language!=='en')return cfg;
    for(const d of cfg.data?.datasets||[])if(d.label)d.label=text(d.label,{protect:false});
    if(cfg.data?.labels)cfg.data.labels=cfg.data.labels.map(v=>text(v));
    return cfg;
  }
  function amountWords(value){
    const small=['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen'];
    const tens=['','','twenty','thirty','forty','fifty','sixty','seventy','eighty','ninety'];
    const words=n=>n<20?small[n]:n<100?tens[Math.floor(n/10)]+(n%10?'-'+small[n%10]:''):n<1000?small[Math.floor(n/100)]+' hundred'+(n%100?' '+words(n%100):''):(()=>{for(const [scale,name]of [[1e12,'trillion'],[1e9,'billion'],[1e6,'million'],[1e3,'thousand']])if(n>=scale)return words(Math.floor(n/scale))+' '+name+(n%scale?' '+words(n%scale):'');})();
    const n=Number(value)||0,cents=Math.round((Math.abs(n)+Number.EPSILON)*100);
    if(!Number.isSafeInteger(cents))throw Error('Amount exceeds the supported range');
    return (n<0?'minus ':'')+words(Math.floor(cents/100))+' yuan'+(cents%100?' and '+words(cents%100)+' cent(s)':' only');
  }
  return {text,translateRoot,translateHTML,translateChart,amountWords,setLanguage,setBusinessValues,getLanguage:()=>language,
    async init(){await setLanguage(language,{persist:false});return language;},disconnect(){observer?.disconnect();observer=null;}};
});
