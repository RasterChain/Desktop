"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const {createRequire} = require("node:module");
const {EventEmitter} = require("node:events");
const {createHash} = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const sha = bytes=>createHash("sha256").update(bytes).digest("hex");

// Exercise the unbundled main entry, the real CLI updater and the real session
// history. The fake child never executes the synthetic core bytes.
function offlineRelease(version) {
  const feed="https://api.github.com/repos/RasterChain/RasterChain/releases/latest";
  const base="https://github.com/RasterChain/RasterChain/releases/download/v"+version+"/";
  const marker="RasterChain-desktop-v1.json";
  const name="RasterChain-linux-amd64.zip";
  const core=Buffer.from("updated inert mock CLI");
  const pin={bytes:core.length,sha256:sha(core)};
  const archive=Buffer.from("inert archive fixture");
  const files=new Map([
    [name,archive],
    [marker,Buffer.from(JSON.stringify({schema:1,chainId:45780,version,platforms:{"linux-amd64":pin}}))]
  ]);
  files.set("SHA256SUMS",Buffer.from([...files].map(([file,bytes])=>sha(bytes)+"  "+file+"\n").join("")));
  const assets=[...files].map(([file,data])=>({name:file,size:data.length,state:"uploaded",
    digest:"sha256:"+sha(data),browser_download_url:base+file}));
  const metadata={tag_name:"v"+version,draft:false,prerelease:false,immutable:true,assets};
  const requests=[];
  let hold;
  return {
    core,requests,
    pause(phase) {
      let resume,entered;
      const reached=new Promise(resolve=>{entered=resolve;});
      hold={url:phase==="checking"?feed:base+name,entered,wait:new Promise(resolve=>{resume=resolve;})};
      return {reached,resume(){hold=null;resume();}};
    },
    async fetch(url) {
      requests.push(url);
      if (hold?.url===url) {
        hold.entered();
        await hold.wait;
      }
      if (url===feed) return Response.json(metadata);
      for (const [file,data] of files) if (url===base+file) return new Response(data);
      throw Error("Unexpected URL in offline CLI fixture");
    },
    extract(bytes,platform,expected) {
      assert.equal(platform,"linux");
      assert.deepEqual(expected,pin);
      assert.deepEqual(bytes,archive);
      return core;
    }
  };
}

async function launcher(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"desktop-session-"));
  const source=path.resolve(__dirname,"../app");
  const entry=path.join(source,"main.cjs");
  const local=createRequire(entry);
  const bundled=path.join(root,"rasterchain-core");
  const original=Buffer.from("bundled inert mock CLI");
  fs.writeFileSync(bundled,original);
  const profile={...local("./package.json"),coreSha256:sha(original)};
  const newer=profile.coreVersion.replace(/\d+$/,value=>String(Number(value)+1));
  const release=offlineRelease(newer);
  const handlers=new Map(), prompts=[], children=[], forbidden=[];
  const web=Object.assign(new EventEmitter(),{isDestroyed:()=>false,setWindowOpenHandler(){},send(){},
    mainFrame:{url:"rasterapp://desktop/index.html"}});
  const event={sender:web,senderFrame:web.mainFrame};
  const invoke=async(name,arg)=>handlers.get("raster:"+name)(event,arg);
  const app=Object.assign(new EventEmitter(),{setName(){},enableSandbox(){},disableHardwareAcceleration(){},
    commandLine:{appendSwitch(){}},requestSingleInstanceLock:()=>true,whenReady:()=>Promise.resolve(),
    isPackaged:false,getPath:()=>root,quit(){forbidden.push("unexpected quit");}});
  t.after(()=>{
    try {app.emit("will-quit");assert.deepEqual(forbidden,[]);}
    finally {fs.rmSync(root,{recursive:true,force:true});}
  });
  const storage=new Map();
  let consent=false;
  const electron={
    app,Menu:{setApplicationMenu(){}},powerMonitor:new EventEmitter(),protocol:{registerSchemesAsPrivileged(){}},
    safeStorage:{
      isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=>"gnome_libsecret",
      encryptString(value) {
        const id="opaque-fixture-"+storage.size;
        storage.set(id,value);
        return Buffer.from(id);
      },
      decryptString:bytes=>storage.get(bytes.toString())
    },
    ipcMain:{handle:(name,handler)=>handlers.set(name,handler)},
    dialog:{
      async showMessageBox(_,options) {
        prompts.push(options);
        const response=consent ? 1 : 0;
        consent=false;
        return {response};
      },
      showErrorBox(){forbidden.push("unexpected startup error");}
    },
    session:{fromPartition:()=>({protocol:{handle(){}},webRequest:{onBeforeRequest(){}},
      setPermissionCheckHandler(){},setPermissionRequestHandler(){},on(){}})},
    BrowserWindow:class extends EventEmitter {webContents=web;isDestroyed(){return false;}loadURL(){}}
  };
  const block=()=>{forbidden.push("unexpected external access");throw Error("Offline fixture");};
  const system=Object.assign(new EventEmitter(),{platform:"linux",resourcesPath:root,env:{},argv:[]});
  function fakeRequire(name) {
    if (name==="electron") return electron;
    if (name==="./package.json") return profile;
    if (name==="node:https") return {request:block,get:block};
    if (name==="node:http") return {get:block,request(options,accept){
      const req=new EventEmitter();
      req.end=body=>{
        const msg=JSON.parse(body);
        if(options.host!=="127.0.0.1" || options.port!==18545 || msg.method!=="xrc_miningStatus") return block();
        const response=Object.assign(new EventEmitter(),{statusCode:200,setEncoding(){return this;}});
        accept(response);
        response.emit("data",JSON.stringify({id:msg.id,jsonrpc:"2.0",error:{code:-32601}}));
        response.emit("end");
      };
      return req;
    }};
    if (name==="node:child_process") return {execFile:block,spawn(file,args,options){
      const child=Object.assign(new EventEmitter(),{file,args,options,stops:0,kill:block});
      child.stderr=Object.assign(new EventEmitter(),{setEncoding(){return this;}});
      child.stdin=Object.assign(new EventEmitter(),{end(){
        child.stops++;
        setImmediate(()=>child.emit("close",0));
      }});
      children.push(child);
      return child;
    }};
    if (name==="./chain-view.cjs") return {createChainView:()=>({
      peerStatus:async()=>null,health:async()=>({state:"connected",height:"42",peers:"1",target:null})
    })};
    if (name==="./cli-updates.cjs") return {
      createCliUpdates:options=>local(name).createCliUpdates({...options,fetch:release.fetch,extract:release.extract})
    };
    if (name==="./updates.cjs") return {...local(name),createUpdates:options=>local(name).createUpdates({...options,fetch:block})};
    return local(name);
  }
  const load=new Function("require","__dirname","process","module","exports",fs.readFileSync(entry,"utf8"));
  const mod={exports:{}};
  load(fakeRequire,source,system,mod,mod.exports);
  await new Promise(resolve=>setImmediate(resolve));
  return {root,profile,newer,release,bundled,original,children,prompts,invoke,
    cli:action=>invoke("cliUpdate",action),approve:()=>{consent=true;}};
}

test("an active miner stays on its selected CLI until an explicitly approved new session",async t=>{
  const f=await launcher(t);
  const {cli,invoke,children,prompts}=f;
  const options={mode:"mine",pool:true,beneficiary:"0x"+"11".repeat(20),cutoff:84,
    gpus:["GPU-12345678-abcd-1234-abcd-123456789abc"]};
  assert.equal((await invoke("status")).state,"stopped");
  assert.equal(children.length,0);
  assert.equal(f.release.requests.length,0);
  f.approve();
  await invoke("start",options);
  assert.equal(children.length,1);
  const running=children[0];
  assert.equal(running.file,f.bundled);
  assert.equal(running.args[0],"mine");
  assert.ok(running.args.includes("--pool"));
  const originalArgs=running.args.slice();
  running.stderr.emit("data","Local RPC ready\nGPU worker ready\n");
  assert.equal((await invoke("status")).state,"running");
  const updated=await cli("check");
  assert.equal(updated.phase,"ready");
  assert.equal(updated.current,f.profile.coreVersion);
  assert.equal(updated.version,f.newer);
  assert.equal(updated.canRestore,true);
  await assert.rejects(cli("restore"));
  assert.equal(prompts.length,1);
  assert.equal(children.length,1);
  assert.equal(running.stops,0);
  assert.deepEqual(running.args,originalArgs);
  assert.deepEqual(fs.readFileSync(running.file),f.original);
  assert.equal((await invoke("sessions","list")).sessions[0].outcome,"active");
  assert.equal((await invoke("status")).phase,"GPU worker ready");
  assert.equal((await invoke("stop")).state,"stopped");
  assert.equal(running.stops,1);

  // A ready download and a previous confirmation confer no consent.
  assert.equal((await invoke("start",options)).canceled,true);
  assert.equal(children.length,1);
  assert.equal((await cli("status")).phase,"ready");
  f.approve();
  await invoke("start",options);
  assert.equal(children.length,2);
  assert.notEqual(children[1].file,f.bundled);
  assert.deepEqual(fs.readFileSync(children[1].file),f.release.core);
  assert.equal((await cli("status")).current,f.newer);
  assert.deepEqual(children[1].args,originalArgs);
  assert.equal((await invoke("status")).reportMining,false);
  assert.equal(prompts.length,3);
  for (const prompt of prompts) {
    assert.equal(prompt.defaultId,0);
    assert.equal(prompt.cancelId,0);
    assert.ok(prompt.detail.includes(options.beneficiary));
    assert.match(prompt.detail,/statistics sharing is off/);
  }
  await invoke("stop");
  assert.deepEqual((await invoke("sessions","list")).sessions.map(row=>row.outcome),["stopped","stopped"]);
  assert.ok(children.every(child=>child.options.shell===false && !child.args.includes("--report-mining")));
});

test("restore requires an idle updater, explicit confirmation and a verified bundled fallback",async t=>{
  const f=await launcher(t);
  const {cli,invoke,prompts,children}=f;
  for (const phase of ["downloading","checking"]) {
    const gate=f.release.pause(phase);
    const checking=cli("check");
    try {
      const reached=await Promise.race([gate.reached.then(()=>true),checking.then(()=>false)]);
      assert.ok(reached,"Did not reach "+phase);
      assert.equal((await cli("status")).phase,phase);
      await assert.rejects(cli("restore"));
      assert.equal(prompts.length,0);
    } finally {
      gate.resume();
      await checking;
    }
  }
  assert.equal((await cli("status")).phase,"ready");
  const canceled=await cli("restore");
  assert.equal(prompts.length,1);
  assert.equal(prompts[0].cancelId,0);
  assert.equal(prompts[0].defaultId,0);
  assert.equal(canceled.canRestore,true);
  assert.equal(canceled.enabled,true);
  assert.equal(children.length,0);
  fs.writeFileSync(f.bundled,"altered bundled fixture");
  f.approve();
  await assert.rejects(cli("restore"));
  assert.equal((await cli("status")).canRestore,true);
  assert.equal((await cli("status")).enabled,true);
  fs.writeFileSync(f.bundled,f.original);
  f.approve();
  const restored=await cli("restore");
  assert.equal(restored.canRestore,false);
  assert.equal(restored.enabled,false);
  assert.equal(restored.current,f.profile.coreVersion);
  assert.equal(children.length,0);
  assert.equal((await invoke("status")).state,"stopped");
  assert.deepEqual((await invoke("sessions","list")).sessions,[]);
  await invoke("start",{mode:"node"});
  assert.equal(children.length,1);
  assert.equal(children[0].file,f.bundled);
  assert.equal(children[0].args[0],"node");
  assert.ok(!children[0].args.includes("--report-mining"));
  await invoke("stop");
});
