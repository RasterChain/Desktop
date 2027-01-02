"use strict";

const {test}=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const {createRequire}=require("node:module");
const {createHash}=require("node:crypto");
const {setTimeout:delay}=require("node:timers/promises");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");

function gate() {
  let resolve;
  const promise=new Promise(done=>{resolve=done;});
  return {promise,resolve};
}

async function until(condition,label) {
  const deadline=Date.now()+5000;
  while (!condition()) {
    assert.ok(Date.now()<deadline,"Timed out waiting for "+label);
    await delay(10);
  }
}

// Use the source main entry so the Electron objects, child, wallet and both
// updaters can be replaced independently. Nothing is executed from the fake
// bundle or installer paths.
async function launcher(t,{holdUpdates=false}={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"desktop-drain-"));
  const entry=path.resolve(__dirname,"../app/main.cjs");
  const local=createRequire(entry);
  const inert=Buffer.from("non-executable test child");
  const profile={...local("./package.json"),coreSha256:createHash("sha256").update(inert).digest("hex")};
  fs.writeFileSync(path.join(root,"rasterchain-core"),inert);
  const lines=[],frames=[],dialogs=[],opened=[],forbidden=[],children=[];
  const count=event=>lines.filter(line=>line===event).length;
  const blocked=()=>{forbidden.push("unexpected external call");throw Error("Offline fixture");};
  const walletGate=gate(),desktopGate=gate(),cliGate=gate();
  if (!holdUpdates) {desktopGate.resolve();cliGate.resolve();}
  const handlers=new Map();
  let install;
  const app=Object.assign(new EventEmitter(),{
    commandLine:{appendSwitch(){}},setName(){},enableSandbox(){},disableHardwareAcceleration(){},
    isPackaged:false,getPath:()=>root,requestSingleInstanceLock:()=>true,whenReady:()=>Promise.resolve(),
    quit() {
      let prevented=false;
      this.emit("before-quit",{preventDefault(){prevented=true;}});
      if (!prevented) {
        lines.push("quit");
        this.emit("will-quit");
      }
    }
  });
  const web=Object.assign(new EventEmitter(),{
    mainFrame:{url:"rasterapp://desktop/index.html"},isDestroyed:()=>false,setWindowOpenHandler(){},
    send(name,data) {if (name==="raster:closing") frames.push(structuredClone(data));}
  });
  const event={sender:web,senderFrame:web.mainFrame};
  const invoke=async(name,input)=>handlers.get("raster:"+name)(event,input);
  const electron={
    app,Menu:{setApplicationMenu(){}},powerMonitor:new EventEmitter(),
    protocol:{registerSchemesAsPrivileged(){}},
    session:{fromPartition:()=>({protocol:{handle(){}},webRequest:{onBeforeRequest(){}},
      setPermissionCheckHandler(){},setPermissionRequestHandler(){},on(){}})},
    ipcMain:{handle:(name,handler)=>handlers.set(name,handler)},
    dialog:{
      async showMessageBox(_win,options) {
        dialogs.push(options);
        return {response:options.type==="question"?1:0};
      },
      showErrorBox(){forbidden.push("startup failed");}
    },
    shell:{async openPath(file){opened.push(file);lines.push("open");return "";},openExternal:blocked},
    BrowserWindow:class extends EventEmitter {
      webContents=web;
      isDestroyed(){return false;} isMinimized(){return false;} isVisible(){return true;}
      loadURL(){} restore(){} show(){} hide(){} focus(){}
    }
  };
  const platform=Object.assign(new EventEmitter(),{platform:"linux",resourcesPath:root,
    execPath:"/opt/rasterchain-desktop/RasterChain",env:{},argv:[]});
  const wallet={
    async invoke(action) {
      lines.push("wallet:"+action);
      if (action==="send") {
        await walletGate.promise;
        lines.push("wallet:finished");
      }
      return true;
    },
    lock(){lines.push("locked");},activity(){},setTimeoutMinutes(){}
  };
  function updater(label,barrier) {
    let done=!holdUpdates;
    return {
      start(){},isBusy:()=>!done,action:async()=>({phase:"idle"}),
      async close() {
        lines.push(label+":closing");
        await barrier.promise;
        done=true;
        lines.push(label+":closed");
      }
    };
  }
  function fakeRequire(name) {
    if (name==="electron") return electron;
    if (name==="./package.json") return profile;
    if (name==="./vault.cjs") return {createVault:()=>wallet};
    if (name==="./updates.cjs") return {createUpdates:options=>{
      install=options.install;
      return updater("desktop",desktopGate);
    }};
    if (name==="./cli-updates.cjs") return {createCliUpdates:({bundled})=>({
      ...updater("cli",cliGate),select:()=>bundled
    })};
    if (name==="node:http" || name==="node:https") return {request:blocked,get:blocked};
    if (name==="node:child_process") return {execFile:blocked,spawn(){
      const child=Object.assign(new EventEmitter(),{kill:blocked});
      child.stdin=Object.assign(new EventEmitter(),{end(){lines.push("end");}});
      child.stderr=Object.assign(new EventEmitter(),{setEncoding(){return this;}});
      children.push(child);
      return child;
    }};
    return local(name);
  }
  t.after(()=>{
    walletGate.resolve();cliGate.resolve();desktopGate.resolve();
    try {
      for (const child of children) if (child.listenerCount("close")) child.emit("close",1);
      assert.deepEqual(forbidden,[]);
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  });
  const load=new Function("require","__dirname","process","module","exports",fs.readFileSync(entry,"utf8"));
  const mod={exports:{}};
  load(fakeRequire,path.dirname(entry),platform,mod,mod.exports);
  await until(()=>handlers.has("raster:wallet"),"IPC registration");
  const file=path.join(root,"mock-installer.deb");
  return {app,invoke,lines,count,frames,dialogs,opened,children,walletGate,cliGate,desktopGate,file,
    install:recheck=>install(file,"1.0.7",recheck)};
}

function checkProgress(frames) {
  assert.ok(frames.some(frame=>frame.title && Array.isArray(frame.rows) && frame.rows.length &&
    frame.rows.every(row=>typeof row.label==="string" && typeof row.state==="string")));
  assert.ok(!JSON.stringify(frames).includes("synthetic-private-marker"));
}

test("quit rejects fresh wallet work, drains active work before locking, then exits once both updaters finish",async t=>{
  const f=await launcher(t,{holdUpdates:true});
  const work=f.invoke("wallet",{action:"send",input:{password:"synthetic-private-marker"}});
  await until(()=>f.count("wallet:send")===1,"wallet operation");
  f.app.quit();
  f.app.quit();
  await assert.rejects(f.invoke("wallet",{action:"add",input:{}}));
  assert.equal(f.count("wallet:add"),0);
  assert.equal(f.count("locked"),0);
  assert.equal(f.count("quit"),0);
  await until(()=>f.frames.length>0,"closing progress");
  f.walletGate.resolve();
  await work;
  await until(()=>f.count("desktop:closing") || f.count("cli:closing"),"update drain");
  assert.equal(f.count("quit"),0);
  const first=f.count("desktop:closing")?"desktop":"cli";
  const second=first==="desktop"?"cli":"desktop";
  f[first+"Gate"].resolve();
  await until(()=>f.count(first+":closed") && f.count(second+":closing"),"second updater");
  assert.equal(f.count("quit"),0);
  f[second+"Gate"].resolve();
  await until(()=>f.count("quit"),"final quit");
  assert.equal(f.count("quit"),1);
  assert.ok(f.lines.indexOf("wallet:finished")<f.lines.indexOf("locked"));
  for (const step of ["locked","desktop:closed","cli:closed"]) {
    assert.ok(f.lines.includes(step) && f.lines.indexOf(step)<f.lines.indexOf("quit"),step);
  }
  checkProgress(f.frames);
});

for (const code of [0,1]) {
  test("installer waits for verified shutdown, child exit "+code,async t=>{
    const f=await launcher(t);
    await f.invoke("start",{mode:"node"});
    assert.equal(f.children.length,1);
    const check=gate();
    const installing=f.install(async()=>{
      f.lines.push("recheck");
      await check.promise;
      f.lines.push("checked");
    });
    await until(()=>f.count("end"),"child shutdown request");
    assert.equal(f.count("end"),1);
    assert.equal(f.count("recheck"),0);
    assert.equal(f.count("quit"),0);
    assert.deepEqual(f.opened,[]);
    await assert.rejects(f.invoke("wallet",{action:"add",input:{}}));
    assert.equal(f.count("wallet:add"),0);
    f.children[0].emit("close",code);
    if (!code) {
      await until(()=>f.count("recheck"),"final installer verification");
      assert.deepEqual(f.opened,[]);
      assert.equal(f.count("quit"),0);
      check.resolve();
      assert.equal(await installing,true);
      assert.deepEqual(f.opened,[f.file]);
      assert.ok(f.lines.indexOf("checked")<f.lines.indexOf("open"));
      await until(()=>f.count("quit"),"installer quit");
    } else {
      check.resolve();
      assert.equal(await installing,false);
      assert.deepEqual(f.opened,[]);
      assert.ok(f.dialogs.length>=2,"failure requires acknowledgement");
    }
    assert.equal(f.count("end"),1);
    assert.equal(f.children.length,1);
    checkProgress(f.frames);
  });
}
