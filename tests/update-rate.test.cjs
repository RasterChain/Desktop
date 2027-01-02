"use strict";
const assert=require("node:assert/strict");
const {createHash}=require("node:crypto");
const fs=require("node:fs/promises");
const os=require("node:os");
const path=require("node:path");
const {test}=require("node:test");
const {createUpdates,createRateGate,RateLimit,releasesURL}=require("../app/updates.cjs");
const {createCliUpdates}=require("../app/cli-updates.cjs");

const halfDay=12*60*60*1000;
function clock(dir,now=Date.parse("2027-01-01T12:00:00Z")){
  const timers=new Map();
  const gate=createRateGate({dir,now:()=>now,setTimer(fn,delay){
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

test("one quota error defers both manual checks until the advertised deadline",async t=>{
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
  await Promise.all([desktop.action("check"),cli.action("check")]);
  assert.equal(calls.length,1);
  await time.advance(1);
  assert.equal(calls.length,1);
  await Promise.all([desktop.action("check"),cli.action("check")]);
  assert.equal(calls.length,3);
  assert.equal(new Set(calls.slice(1)).size,2);
  assert.equal((await desktop.action("status")).phase,"current");
  assert.equal((await cli.action("status")).phase,"current");
  await Promise.all([desktop.close(),cli.close()]);
  assert.equal(time.timers.size,0);
});

test("Desktop and CLI keep separate 12-hour windows across restarts and opt-outs",async t=>{
  const options=await fixture(t),calls=[];
  const fetch=async url=>{calls.push(url.includes("/Desktop/")?"desktop":"cli");return current();};
  function launch(time){
    const config={...options,fetch,rateGate:time.gate};
    const desktop=createUpdates(config),cli=createCliUpdates(config);
    desktop.start();cli.start();
    const close=()=>Promise.all([desktop.close(),cli.close()]);
    t.after(close);
    return {desktop,cli,close};
  }
  let time=clock(options.dir),services=launch(time);
  await time.advance(14999);
  assert.deepEqual(calls,[]);
  await time.advance(1);
  await time.advance(15000);
  assert.deepEqual(calls,["desktop","cli"]);
  const desktopAt=(await services.desktop.action("status")).checkedAt;
  const cliAt=(await services.cli.action("status")).checkedAt;
  await services.close();
  time=clock(options.dir,time.gate.now());
  services=launch(time);
  assert.equal((await services.desktop.action("status")).checkedAt,desktopAt);
  assert.equal((await services.cli.action("status")).checkedAt,cliAt);
  await time.advance(halfDay-15001);
  assert.equal(calls.length,2);
  await time.advance(1);
  assert.deepEqual(calls,["desktop","cli","desktop"]);
  await services.cli.action("disable");
  await time.advance(15000);
  assert.equal(calls.length,3);
  await services.desktop.action("check");
  assert.equal(calls.length,4);
  await services.close();
  time=clock(options.dir,time.gate.now());
  services=launch(time);
  await time.advance(halfDay-1);
  assert.equal(calls.length,4);
  await time.advance(1);
  assert.equal(calls.length,5);
  assert.equal(calls.at(-1),"desktop");
  assert.equal((await services.cli.action("status")).enabled,false);
});

test("a 429 survives restart and never causes a rapid automatic retry",async t=>{
  const options=await fixture(t),calls=[];
  const fetch=async url=>{
    calls.push(url.includes("/Desktop/")?"desktop":"cli");
    return new Response(null,{status:429,headers:{"Retry-After":"120"}});
  };
  let time=clock(options.dir);
  const first=createUpdates({...options,fetch,rateGate:time.gate});
  first.start();
  await time.advance(15000);
  assert.deepEqual(calls,["desktop"]);
  await first.close();
  time=clock(options.dir,time.gate.now());
  const desktop=createUpdates({...options,fetch,rateGate:time.gate});
  const cli=createCliUpdates({...options,fetch,rateGate:time.gate});
  t.after(()=>Promise.all([desktop.close(),cli.close()]));
  desktop.start();cli.start();
  await time.advance(30000);
  assert.match((await cli.action("check")).message,/Retry after 2027-01-01 12:02:15 UTC/);
  assert.equal((await cli.action("status")).checkedAt,undefined);
  await time.advance(89999);
  assert.deepEqual(calls,["desktop"]);
  await time.advance(1);
  assert.deepEqual(calls,["desktop","cli"]);
  await time.advance(halfDay-120001);
  assert.equal(calls.length,2);
  await time.advance(1);
  assert.deepEqual(calls,["desktop","cli","desktop"]);
  await time.advance(120000);
  assert.deepEqual(calls,["desktop","cli","desktop","cli"]);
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
