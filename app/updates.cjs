"use strict";
const {publicAgent}=require("./transport.cjs");

const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const {createHash,randomUUID} = require("node:crypto");
const releasesURL = "https://github.com/RasterChain/Desktop/releases";
const feed = "https://api.github.com/repos/RasterChain/Desktop/releases/latest";
const stable = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
const hex = /^[0-9a-f]{64}$/;
const maxPackage = 512 * 1024 * 1024;
const checkInterval = 12 * 60 * 60 * 1000;
const maxCooldown = 6 * 60 * 60 * 1000;

class RateLimit extends Error {
  constructor(until) {
    super(`GitHub is limiting update checks. Retry after ${new Date(Math.ceil(until/1000)*1000).toISOString().slice(0,19).replace("T"," ")} UTC.`);
  }
}

function createRateGate({dir,now=Date.now,setTimer=setTimeout,clearTimer=clearTimeout}={}) {
  let until=0;
  const file=dir && path.join(dir,"update-schedule.json");
  const checks={desktop:0,cli:0};
  if(file) {
    try {
      const info=fs.lstatSync(file);
      if(!info.isFile() || info.size>1024) throw Error();
      const saved=JSON.parse(fs.readFileSync(file,"utf8"));
      const time=now();
      for(const key of Object.keys(checks)) {
        if(Number.isSafeInteger(saved[key]) && saved[key]>0) checks[key]=Math.min(saved[key],time);
      }
      if(Number.isSafeInteger(saved.until)) until=Math.min(saved.until,time+maxCooldown);
    } catch {} // Fresh profile or unreadable cache. Preferences are separate.
  }
  function persist() {
    if(!file) return;
    const tmp=file+"."+randomUUID();
    try {
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      fs.writeFileSync(tmp,JSON.stringify({...checks,until}),{flag:"wx",mode:0o600,flush:true});
      fs.renameSync(tmp,file);
    } finally { try {fs.unlinkSync(tmp);} catch {} }
  }
  function begin(key) {
    const time=now();
    if(time<until) throw new RateLimit(until);
    // Reserve before any network I/O. A failed or interrupted attempt counts too.
    checks[key]=time;
    persist();
    return new Date(time).toISOString();
  }
  let last=Promise.resolve();
  function request(fetch,url,options) {
    let started=false;
    const task=last.then(async()=>{
      options.signal.throwIfAborted();
      if(now()<until) throw new RateLimit(until);
      started=true;
      const response=await fetch(url,options);
      if(options.signal.aborted){response.body?.destroy?.();options.signal.throwIfAborted();}
      const retry=response.headers?.get("retry-after");
      const emptyQuota=response.headers?.get("x-ratelimit-remaining")==="0";
      if(response.status===429 || (response.status===403 && (emptyQuota || retry))) {
        response.body?.destroy?.();
        const time=now();
        const retryAt=/^\d+$/.test(retry??"") ? time+Number(retry)*1000 : Date.parse(retry??"");
        const reset=Number(response.headers?.get("x-ratelimit-reset"))*1000;
        until=time+Math.min(maxCooldown,Math.max(60000,(retryAt||0)-time,(reset||0)-time));
        try {persist();} catch {} // Keep the in-memory deadline and accurate error.
        throw new RateLimit(until);
      }
      return response;
    });
    last=task.catch(()=>{});
    return Promise.race([task,new Promise((_,reject)=>{
      const aborted=()=>{if(!started) reject(options.signal.reason);};
      options.signal.addEventListener("abort",aborted,{once:true});
      if(options.signal.aborted) aborted();
      void task.finally(()=>options.signal.removeEventListener("abort",aborted)).catch(()=>{});
    })]);
  }
  return {request,now,setTimer,clearTimer,begin,checked:key=>checks[key],get until(){return until;}};
}

const profiles=new Map();
function sharedRateGate(dir) {
  if(!profiles.has(dir)) profiles.set(dir,createRateGate({dir}));
  return profiles.get(dir);
}

function updateSchedule(action,enabled,gate,initial,key) {
  let timer,started=false,closed=false;
  function plan() {
    gate.clearTimer(timer);
    if(!started || closed || !enabled()) return;
    const due=Math.max(gate.until,gate.checked(key)+checkInterval);
    timer=gate.setTimer(async()=>{
      timer=undefined;
      if(closed || !enabled()) return;
      // The other feed may have hit a quota since this timer was armed.
      if(gate.now()<Math.max(due,gate.until)) return plan();
      await action("check"); // Completion schedules the next eligible attempt.
    },Math.max(initial,due-gate.now()));
    timer?.unref?.();
  }
  return {
    start(){if(!started){started=true;plan();}},
    begin:()=>gate.begin(key),
    checkedAt:gate.checked(key)?new Date(gate.checked(key)).toISOString():undefined,
    retry:plan,
    close(){closed=true;gate.clearTimer(timer);timer=undefined;}
  };
}

function requireValid(value) {
  if (!value) throw Error("Update verification failed.");
}

function newer(version, current) {
  const prior = current.split(".").map(Number);
  const incoming = version.split(".").map(Number);
  const i = incoming.findIndex((value,i)=>value !== prior[i]);
  return i >= 0 && incoming[i] > prior[i];
}

function download(url, {signal}) {
  return new Promise((resolve,reject)=>{
    const request = https.get(url, {signal, agent:publicAgent(),
      headers:{"User-Agent":"RasterChain-Desktop","Accept":url.startsWith("https://api.github.com/")?"application/vnd.github+json":"application/octet-stream"}},
    response=>resolve({status:response.statusCode,body:response,headers:{get:key=>response.headers[key]}}));
    request.on("error",reject);
  });
}

async function digestFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function makeReader(fetch,signalForRequest,rateGate=sharedRateGate()) {
  return async function read(url,limit,asset,handle,raw=false) {
    const signal=AbortSignal.any([signalForRequest(),AbortSignal.timeout(handle||raw?240000:20000)]);
    let response;
    for (let attempt=0;attempt<3;attempt++) {
      response=await rateGate.request(fetch,url,{redirect:"manual",signal});
      if (response.status===200) break;
      response.body?.destroy?.();
      requireValid(asset && [301,302,303,307,308].includes(response.status));
      const target=new URL(response.headers.get("location"));
      requireValid(target.protocol==="https:" && !target.username && !target.password && !target.port &&
        ["release-assets.githubusercontent.com","objects.githubusercontent.com"].includes(target.hostname));
      url=target.href;
    }
    requireValid(response.status===200 && response.body);
    const chunks=[], hash=createHash("sha256");
    let count=0;
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      count+=chunk.length;
      requireValid(count<=limit);
      hash.update(chunk);
      if (handle) await handle.writeFile(chunk);
      else chunks.push(chunk);
    }
    if (asset) requireValid(count===asset.size && "sha256:"+hash.digest("hex")===asset.digest);
    if (!handle) return raw?Buffer.concat(chunks):Buffer.concat(chunks).toString("utf8");
  };
}

function createUpdates({dir,current,kind,fetch=download,install,releases,rateGate=sharedRateGate(dir)}) {
  requireValid(stable.test(current));
  const folder=path.join(dir,"updates");
  const prefs=path.join(dir,"update-checks.json");
  let enabled=true;
  try { enabled=JSON.parse(fs.readFileSync(prefs,"utf8")).enabled===true; }
  catch (e) { if (e.code!=="ENOENT") enabled=false; }
  let state={phase:"idle",current,enabled}, busy=false, closed=false, candidate, controller, working, handingOff=false;
  const snapshot=()=>({...state});
  const publish=(phase,message="")=>{state={...state,phase,message};};

  const read=makeReader(fetch,()=>controller.signal,rateGate);
  const schedule=updateSchedule(action,()=>state.enabled && !busy,rateGate,15000,"desktop");
  if(schedule.checkedAt) state.checkedAt=schedule.checkedAt;

  async function prune(keep) {
    let entries;
    try { entries=await fs.promises.readdir(folder,{withFileTypes:true}); }
    catch { return; }
    if (!(await fs.promises.lstat(folder)).isDirectory()) throw Error();
    const owned=/^(?:[0-9a-f-]{36}\.part|RasterChain-Desktop-Setup-\d+\.\d+\.\d+-x64\.exe|rasterchain-desktop_\d+\.\d+\.\d+_amd64\.deb)$/;
    for (const file of entries) {
      if (file.isFile() && file.name!==keep && owned.test(file.name)) {
        await fs.promises.unlink(path.join(folder,file.name)).catch(()=>{});
      }
    }
  }

  async function check() {
    candidate=null;
    controller=new AbortController();
    state={current,enabled:state.enabled,phase:"checking",checkedAt:schedule.begin()};
    const data=JSON.parse(await read(feed,1024*1024));
    const tag=data.tag_name;
    requireValid(typeof tag==="string" && tag.startsWith("v") && stable.test(tag.slice(1)) &&
      data.draft===false && data.prerelease===false);
    const version=tag.slice(1);
    if (!newer(version,current)) {
      await prune();
      return publish("current","No newer stable release is available.");
    }
    state.version=version;
    if (data.immutable!==true) return publish("manual","This GitHub release is not immutable. Automatic installation is disabled.");
    if (!["windows","linux"].includes(kind)) return publish("manual","Extract the new portable ZIP into a fresh folder. Keep your previous copy.");
    const name=kind==="windows"?"RasterChain-Desktop-Setup-"+version+"-x64.exe":"rasterchain-desktop_"+version+"_amd64.deb";
    function asset(filename,limit) {
      const matches=data.assets.filter(x=>x.name===filename);
      requireValid(matches.length===1);
      const item=matches[0];
      requireValid(item.state==="uploaded" && Number.isSafeInteger(item.size) && item.size>0 &&
        item.size<=limit && /^sha256:[a-f0-9]{64}$/.test(item.digest) &&
        item.browser_download_url===releasesURL+"/download/"+tag+"/"+filename);
      return item;
    }
    const sums=asset("SHA256SUMS",16384), binary=asset(name,maxPackage);
    const manifest=await read(sums.browser_download_url,sums.size,sums);
    const lines=manifest.trimEnd().split(/\r?\n/);
    const rows=lines.map(line=>/^([a-f0-9]{64})  ([A-Za-z0-9._-]+)$/.exec(line));
    requireValid(rows.length && rows.every(Boolean) && new Set(rows.map(x=>x[2])).size===rows.length);
    const expected=rows.find(row=>row[2]===name)?.[1];
    requireValid(hex.test(expected) && binary.digest==="sha256:"+expected);
    await fs.promises.mkdir(folder,{recursive:true,mode:0o700});
    requireValid((await fs.promises.lstat(folder)).isDirectory());
    await prune(name);
    const file=path.join(folder,name);
    const valid=async()=>{
      const info=await fs.promises.lstat(file);
      requireValid(info.isFile() && info.size===binary.size && await digestFile(file)===expected);
    };
    try { await valid(); }
    catch {
      publish("downloading","Downloading the verified GitHub release.");
      const temp=path.join(folder,randomUUID()+".part");
      try {
        const out=await fs.promises.open(temp,"wx",0o600);
        try { await read(binary.browser_download_url,binary.size,binary,out); await out.sync(); }
        finally { await out.close(); }
        controller.signal.throwIfAborted();
        await fs.promises.rename(temp,file);
        await valid();
      } finally { await fs.promises.unlink(temp).catch(()=>{}); }
    }
    async function revalidate() {
      const latest=JSON.parse(await read(feed,1024*1024));
      requireValid(latest.tag_name===tag && latest.immutable===true && latest.prerelease===false && latest.draft===false);
      for (const original of [binary,sums]) {
        const found=latest.assets.filter(a=>a.name===original.name);
        requireValid(found.length===1 && found[0].state==="uploaded" &&
          found[0].size===original.size && found[0].digest===original.digest &&
          found[0].browser_download_url===original.browser_download_url);
      }
      await valid();
    }
    candidate={file,version,valid,revalidate};
    publish("ready","Checked against GitHub’s release digest and SHA256SUMS. The installer will ask for approval.");
  }

  async function action(name) {
    if (closed || name==="status") return snapshot();
    if (name==="releases") { await releases(); return snapshot(); }
    if (busy) {
      if (name==="disable" || name==="enable") throw Error("Wait for the current check to finish.");
      return snapshot();
    }
    busy=true;
    working=perform(name);
    return working;
  }
  async function perform(name) {
    try {
      if (name==="check") await check();
      else if (name==="enable" || name==="disable") {
        const tmp=prefs+"."+randomUUID();
        try {
          await fs.promises.mkdir(dir,{recursive:true,mode:0o700});
          await fs.promises.writeFile(tmp,JSON.stringify({enabled:name==="enable"}),{flag:"wx",mode:0o600,flush:true});
          await fs.promises.rename(tmp,prefs);
          state.enabled=name==="enable";
        } finally { await fs.promises.unlink(tmp).catch(()=>{}); }
      } else if (name==="install" && state.phase==="ready" && candidate) {
        await candidate.revalidate();
        if (!closed) {
          handingOff=true;
          try { if (await install(candidate.file,candidate.version,candidate.valid)) publish("idle","Installer opened."); }
          finally { handingOff=false; }
        }
      }
    } catch (error) {
      candidate=null;
      if(!closed) publish("error",error instanceof RateLimit?error.message:name==="install"?"Could not safely start the installer. Check again or use GitHub Releases.":
        name==="check"?"Could not retrieve or verify the GitHub release. Try again later.":"Could not save update preferences.");
    } finally { busy=false; if(!closed) schedule.retry(); }
    return snapshot();
  }
  async function close(){closed=true;schedule.close();controller?.abort();if(!handingOff) await working;}
  return {action,start:schedule.start,close,isBusy:()=>busy};
}

module.exports={createUpdates,releasesURL,download,makeReader,newer,stable,createRateGate,sharedRateGate,updateSchedule,RateLimit};
