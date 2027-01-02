"use strict";
const assert=require("node:assert/strict");
const {createHash}=require("node:crypto");
const fs=require("node:fs/promises");
const os=require("node:os");
const path=require("node:path");
const {test}=require("node:test");
const {createUpdates,createRateGate,RateLimit,releasesURL}=require("../app/updates.cjs");
const {createCliUpdates}=require("../app/cli-updates.cjs");

function clock(){
  let now=Date.parse("2027-01-01T12:00:00Z");
  const timers=new Map();
  const gate=createRateGate({now:()=>now,setTimer(fn,delay){
    const handle={};timers.set(handle,{fn,at:now+delay});return handle;
  },clearTimer:handle=>timers.delete(handle)});
  return {gate,timers,async advance(ms){
    now+=ms;
    const due=[...timers].filter(([,timer])=>timer.at<=now);
    await Promise.all(due.map(async ([handle,timer])=>{if(timers.delete(handle))await timer.fn();}));
  }};
}

async function fixture(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"raster-rate-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return {dir,current:"1.0.4",kind:"portable",bundled:{version:"1.0.4"},platform:"linux"};
}
const current=()=>Response.json({tag_name:"v1.0.4",draft:false,prerelease:false,immutable:true,assets:[]});

test("one quota error defers both feeds until the advertised deadline",async t=>{
  const options=await fixture(t),time=clock(),{gate}=time,calls=[];
  const fetch=async url=>{
    calls.push(url);
    return calls.length===1 ? new Response(null,{status:403,headers:{
      "Retry-After":"120","X-RateLimit-Remaining":"0","X-RateLimit-Reset":String(gate.now()/1000+183)
    }}) : current();
  };
  const desktop=createUpdates({...options,fetch,rateGate:gate});
  const cli=createCliUpdates({...options,fetch,rateGate:gate});
  t.after(()=>Promise.all([desktop.close(),cli.close()]));
  const states=await Promise.all([desktop.action("check"),cli.action("check")]);
  assert.equal(calls.length,1);
  for(const state of states)assert.match(state.message,/Retry after 2027-01-01 12:03:03 UTC/);
  await time.advance(182999);
  assert.equal(calls.length,1);
  await time.advance(1);
  assert.equal(calls.length,3);
  assert.equal(new Set(calls.slice(1)).size,2);
  assert.equal((await desktop.action("status")).phase,"current");
  assert.equal((await cli.action("status")).phase,"current");
  await Promise.all([desktop.close(),cli.close()]);
  assert.equal(time.timers.size,0);
});

test("429 accepts HTTP dates with a bounded delay and ordinary 403 stays distinct",async()=>{
  const {gate,advance}=clock();
  const signal=new AbortController().signal;
  const request=(status,headers)=>gate.request(async()=>new Response(null,{status,headers}),"https://api.github.com/",{signal});
  assert.equal((await request(403,{})).status,403);
  assert.equal(gate.until,0);
  const late=new Date(gate.now()+86400000).toUTCString();
  await assert.rejects(request(429,{"Retry-After":late}),RateLimit);
  assert.equal(gate.until-gate.now(),21600000);
  await advance(21600000);
  await assert.rejects(request(429,{"Retry-After":"1"}),RateLimit);
  assert.equal(gate.until-gate.now(),60000);
});

test("both close methods abort immediately and wait for in-flight work",async t=>{
  const options=await fixture(t);
  for(const create of [createUpdates,createCliUpdates]){
    const started=Promise.withResolvers(),response=Promise.withResolvers();
    let signal;
    const {gate,timers}=clock();
    const service=create({...options,rateGate:gate,fetch:async (_,request)=>{
      signal=request.signal;started.resolve();return response.promise;
    }});
    const check=service.action("check");
    await started.promise;
    assert.equal(service.isBusy(),true);
    let settled=false;
    const closing=service.close().then(()=>{settled=true;});
    assert.equal(signal.aborted,true);
    await Promise.resolve();
    assert.equal(settled,false);
    response.resolve(current());
    await Promise.all([check,closing]);
    assert.equal(service.isBusy(),false);
    assert.equal(timers.size,0);
  }
});

test("installer handoff can await its updater close",{timeout:5000},async t=>{
  const options=await fixture(t);
  const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
  const name="RasterChain-Desktop-Setup-1.0.5-x64.exe";
  const inert=Buffer.from("inert installer fixture");
  const files=new Map([[name,inert],["SHA256SUMS",Buffer.from(`${sha(inert)}  ${name}\n`)]]);
  const assets=[...files].map(([name,bytes])=>({name,state:"uploaded",size:bytes.length,
    digest:"sha256:"+sha(bytes),browser_download_url:`${releasesURL}/download/v1.0.5/${name}`}));
  const release={tag_name:"v1.0.5",draft:false,prerelease:false,immutable:true,assets};
  const service=createUpdates({...options,kind:"windows",rateGate:clock().gate,
    fetch:async url=>url.startsWith("https://api.github.com/") ? Response.json(release) : new Response(files.get(url.split("/").at(-1))),
    install:async (_file,_version,valid)=>{await service.close();await valid();return true;}});
  assert.equal((await service.action("check")).phase,"ready");
  assert.equal((await service.action("install")).phase,"idle");
  assert.equal(service.isBusy(),false);
});
