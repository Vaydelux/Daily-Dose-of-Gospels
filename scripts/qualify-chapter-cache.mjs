import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

// Real IndexedDB in isolated Chromium; no application credentials or network API.
if (process.argv.includes("--preview")) {
  console.log("Chapter cache browser qualification is opt-in.");
  process.exit(0);
}
const temp = mkdtempSync(join(tmpdir(),"ddog-cache-"));
const env=Object.fromEntries(["PATH","HOME","USERPROFILE","SystemRoot","TEMP","TMP","LANG","LD_LIBRARY_PATH","FONTCONFIG_PATH"].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
const compiled=ts.transpileModule(readFileSync("src/lib/bible/chapter-store.ts","utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
let browser,server;
const checks=[];
async function check(name,fn){
 const context=await browser.newContext();
 try{
  const p=await context.newPage();
  await context.route("**/*",route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
  await p.goto(base);
  const result=await p.evaluate(fn);
  assert.equal(result,true);
  checks.push({name,passed:true});console.log("CACHE_PASS "+name);
 }catch(e){checks.push({name,passed:false});console.error("CACHE_FAIL "+name+" "+String(e.message).slice(0,500));}
 finally{await context.close();}
}
let base;
try{
 const packages = process.env.QUALIFICATION_CHROMIUM ? ["playwright-core@1.65.1"] : ["playwright-core@1.65.1","@sparticuz/chromium@141.0.0"];
 const install=spawnSync("npm",["install","--prefix",temp,"--no-save","--no-package-lock","--ignore-scripts","--no-audit","--no-fund",...packages],{env,stdio:"inherit",timeout:120000,shell:process.platform==="win32"});
 if(install.error||install.status!==0)throw Error("QA dependencies unavailable");
 const require=createRequire(join(temp,"package.json"));
 const {chromium}=require("playwright-core");
 let executable=process.env.QUALIFICATION_CHROMIUM;
 if(!executable&&process.platform==="linux"){const raw=require("@sparticuz/chromium");executable=await (raw.default??raw).executablePath();}
 if(!executable)throw Error("Set QUALIFICATION_CHROMIUM to a local Chrome executable");
 for(const k of ["LD_LIBRARY_PATH","FONTCONFIG_PATH","FONTCONFIG_FILE"])if(process.env[k])env[k]=process.env[k];
 browser=await chromium.launch({executablePath:executable,headless:true,env,args:["--no-sandbox","--disable-setuid-sandbox","--disable-dev-shm-usage","--disable-background-networking","--disable-gpu"],timeout:20000});
 server=createServer((req,res)=>{
  if(req.url==="/cache.js"){res.setHeader("Content-Type","text/javascript");res.end(compiled);}
  else if(req.url==="/"){res.setHeader("Content-Type","text/html");res.end("<!doctype html><title>Cache QA</title>");}
  else {res.statusCode=404;res.end();}
 });
 await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
 base="http://127.0.0.1:"+server.address().port;
 // Fixtures use synthetic text, never the upstream Bible API.
 const cases=[
 ["legacy v1 shelf upgrades without losing chapters",async()=>{
  const legacy=await new Promise((resolve,reject)=>{
   const request=indexedDB.open("ddog-bible",1);
   request.onupgradeneeded=()=>request.result.createObjectStore("chapters");
   request.onerror=()=>reject(request.error);
   request.onsuccess=()=>{
    const db=request.result;const tx=db.transaction("chapters","readwrite");
    tx.objectStore("chapters").put({doc:{translationId:"kjv",bookId:"QA",chapter:7,verses:[{text:"legacy fixture"}],highlight:[]},at:123},"kjv:QA:7");
    tx.oncomplete=()=>{db.close();resolve(true);};tx.onerror=()=>reject(tx.error);
   };
  });
  const c=await import("/cache.js");const cached=await c.getCachedChapter("kjv","QA",7);
  const db=await new Promise((resolve,reject)=>{const q=indexedDB.open("ddog-bible");q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
  const ok=legacy&&cached?.verses[0]?.text==="legacy fixture"&&db.version===2&&db.objectStoreNames.contains("meta");
  db.close();return ok;
 }],
 ["blocked v1 upgrade falls back and recovers",async()=>{
  const request=indexedDB.open("ddog-bible",1);
  request.onupgradeneeded=()=>request.result.createObjectStore("chapters");
  const legacy=await new Promise((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
  const c=await import("/cache.js");
  const d=n=>({translationId:"kjv",bookId:"QA",chapter:n,verses:[{text:"fixture"}],highlight:[]});
  await c.storeChapter(d(1));
  await new Promise(r=>setTimeout(r,1100));legacy.close();
  await new Promise(r=>setTimeout(r,50));await c.storeChapter(d(2));
  const db=await new Promise((resolve,reject)=>{const q=indexedDB.open("ddog-bible");q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
  const stored=await new Promise((resolve,reject)=>{const q=db.transaction("chapters").objectStore("chapters").get("kjv:QA:2");q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
  const ok=db.version===2&&stored?.doc?.chapter===2;db.close();return ok;
 }],

 ["memory capacity and update recency",async()=>{
  const c=await import("/cache.js");
  const doc=n=>({translationId:"kjv",bookId:"QA",chapter:n,verses:[{text:"fixture"}],highlight:[]});
  for(let n=1;n<=80;n++)await c.storeChapter(doc(n));
  await c.storeChapter(doc(40));
  if(!c.peekMemory("kjv","QA",1))return false;
  await c.storeChapter(doc(81));
  return !c.peekMemory("kjv","QA",2)&&!!c.peekMemory("kjv","QA",40);
 }],
 ["persistent bound and atomic eviction",async()=>{
  const c=await import("/cache.js");
  for(let n=1;n<=270;n++)await c.storeChapter({translationId:"kjv",bookId:"QA",chapter:n,verses:[{text:"fixture"}],highlight:[]});
  const db=await new Promise((r,j)=>{const q=indexedDB.open("ddog-bible");q.onsuccess=()=>r(q.result);q.onerror=()=>j(q.error);});
  const keys=await new Promise((r,j)=>{const q=db.transaction("chapters").objectStore("chapters").getAllKeys();q.onsuccess=()=>r(q.result);q.onerror=()=>j(q.error);});
  db.close();return keys.length===250&&keys.includes("kjv:QA:270")&&!keys.includes("kjv:QA:1");
 }],
 ["shelf promotion retains memory cap",async()=>{
  const c=await import("/cache.js");
  for(let n=1;n<=160;n++)await c.storeChapter({translationId:"kjv",bookId:"QA",chapter:n,verses:[{text:"fixture"}],highlight:[]});
  for(let n=1;n<=80;n++)if(!(await c.getCachedChapter("kjv","QA",n)))return false;
  return !c.peekMemory("kjv","QA",160)&&!!c.peekMemory("kjv","QA",80);
 }],
 ["persistent shelf recency stays ordered within one millisecond",async()=>{
  const c=await import("/cache.js");const originalNow=Date.now;Date.now=()=>1000;
  try{
   for(let n=1;n<=250;n++)await c.storeChapter({translationId:"kjv",bookId:"QA",chapter:n,verses:[{text:"fixture"}],highlight:[]});
   await c.getCachedChapter("kjv","QA",1);
   await c.storeChapter({translationId:"kjv",bookId:"QA",chapter:251,verses:[{text:"fixture"}],highlight:[]});
   return !!(await c.getCachedChapter("kjv","QA",1))&&!(await c.getCachedChapter("kjv","QA",2));
  }finally{Date.now=originalNow;}
 }],
 ["simultaneous cold requests deduplicate",async()=>{
  const c=await import("/cache.js");let calls=0;
  window.fetch=async()=>{calls++;await new Promise(r=>setTimeout(r,30));return new Response(JSON.stringify({translationId:"kjv",bookId:"QA",chapter:1,verses:[{text:"fixture"}]}));};
  const results=await Promise.all(Array.from({length:10},()=>c.getChapter("kjv","QA",1)));
  return calls===1&&results.every(x=>x.doc.chapter===1)&&(await c.getChapter("kjv","QA",1)).source==="memory";
 }],
 ["network failure releases in-flight key",async()=>{
  const c=await import("/cache.js");let calls=0;
  window.fetch=async()=>{calls++;if(calls===1)throw Error("fixture");return new Response(JSON.stringify({translationId:"kjv",bookId:"QA",chapter:1,verses:[{text:"fixture"}]}));};
  const failed=await c.getChapter("kjv","QA",1).then(()=>false,()=>true);
  return failed&&(await c.getChapter("kjv","QA",1)).doc.chapter===1&&calls===2;
 }],
 ["unavailable IndexedDB recovers after retry",async()=>{
  const c=await import("/cache.js");const original=indexedDB.open.bind(indexedDB);let attempts=0;
  Object.defineProperty(indexedDB,"open",{configurable:true,value:(...a)=>{if(++attempts===1)throw Error("fixture");return original(...a);}});
  const d=n=>({translationId:"kjv",bookId:"QA",chapter:n,verses:[{text:"fixture"}],highlight:[]});
  await c.storeChapter(d(1));if(!c.peekMemory("kjv","QA",1))return false;
  await new Promise(r=>setTimeout(r,1100));await c.storeChapter(d(2));
  const db=await new Promise((r,j)=>{const q=original("ddog-bible");q.onsuccess=()=>r(q.result);q.onerror=()=>j(q.error);});
  const q=await new Promise((r,j)=>{const q=db.transaction("chapters").objectStore("chapters").get("kjv:QA:2");q.onsuccess=()=>r(q.result);q.onerror=()=>j(q.error);});db.close();return attempts===2&&q.doc.chapter===2;
 }],
 ["prefetch is best effort and failures do not throw",async()=>{
  const c=await import("/cache.js");
  window.fetch=async()=>{throw Error("fixture");};if(await c.prefetchChapter("kjv","QA",1))return false;
  window.fetch=async()=>new Response(JSON.stringify({translationId:"kjv",bookId:"QA",chapter:1,verses:[{text:"fixture"}]}));
  return await c.prefetchChapter("kjv","QA",1)&&!!c.peekMemory("kjv","QA",1);
 }]
 ];
 for(let i=0;i<cases.length;i+=2)await Promise.all(cases.slice(i,i+2).map(([name,fn])=>check(name,fn)));
 console.log("CACHE_SUMMARY "+JSON.stringify({passed:checks.filter(c=>c.passed).length,total:cases.length,browser:browser.version()}));
 if(checks.length!==cases.length||checks.some(c=>!c.passed))process.exitCode=1;
}finally{
 if(browser)await browser.close().catch(()=>{});
 if(server)await new Promise(resolve=>server.close(resolve));
 rmSync(temp,{recursive:true,force:true});
}
