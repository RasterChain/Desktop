"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {EventEmitter} = require("node:events");
const {createRequire} = require("node:module");
const {createHash} = require("node:crypto");

// Load the packaged main entry with fake Electron, hardware and network boundaries.
test("packaged launcher requires explicit mining consent, closes cleanly and detects a renderer crash", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"raster-desktop-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const archive = process.env.APP_ASAR;
  const source = path.resolve(__dirname, "../app");
  const local = createRequire(path.join(source,"main.cjs"));
  const read = file => archive ?
    createRequire(require.resolve("../build/package.json"))("@electron/asar").extractFile(archive,file).toString() :
    fs.readFileSync(path.join(source,file),"utf8");
  const profile = JSON.parse(read("package.json"));
  assert.equal(profile.version,"1.0.3");
  const dummy = "inert child";
  fs.writeFileSync(path.join(root,"rasterchain-core"),dummy);
  if (archive) assert.match(profile.coreSha256,/^[0-9a-f]{64}$/);
  profile.coreSha256 = createHash("sha256").update(dummy).digest("hex");
  const handlers = new Map();
  const web = Object.assign(new EventEmitter(),{isDestroyed:()=>false, setWindowOpenHandler(){},send(){},
    mainFrame:{url:"rasterapp://desktop/index.html"}});
  const event = {sender:web,senderFrame:web.mainFrame};
  const invoke = (name,input)=>handlers.get("raster:"+name)(event,input);
  let answer=0, prompt, child, args, quits=0;
  const app = Object.assign(new EventEmitter(),{setName(){},enableSandbox(){},disableHardwareAcceleration(){},
    commandLine:{appendSwitch(){}},requestSingleInstanceLock:()=>true,whenReady:()=>Promise.resolve(),
    getPath:()=>root,quit:()=>quits++});
  const electron = {protocol:{registerSchemesAsPrivileged(schemes){assert.equal(schemes[0].scheme,"rasterapp");}},app,Menu:{setApplicationMenu(){}},powerMonitor:new EventEmitter(),
    ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},
    dialog:{showMessageBox:async (_,options)=>{prompt=options;return {response:answer};},
      showErrorBox(){assert.fail("startup failed");}},
    session:{fromPartition:()=>({protocol:{handle(scheme){assert.equal(scheme,"rasterapp");}},webRequest:{onBeforeRequest(){}},setPermissionCheckHandler(){},setPermissionRequestHandler(){},on(){}})},
    BrowserWindow:class extends EventEmitter {webContents=web;isDestroyed(){return false;}loadURL(){}}
  };
  const platform = Object.assign(new EventEmitter(),{platform:"linux",resourcesPath:root,env:{}});
  const fakeRequire = name => {
    if (name==="electron") return electron;
    if (name==="./package.json") return profile;
    if (name==="node:child_process") return {execFile:()=>assert.fail("hardware access"),spawn:(_,a)=>{
      args=a;
      child = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(),{end:()=>setImmediate(()=>child.emit("close",0))});
      child.stderr = Object.assign(new EventEmitter(),{setEncoding(){return this;}});
      return child;
    }};
    if (["node:http","node:https"].includes(name)) return {request:()=>assert.fail("network access")};
    return local(name);
  };
  const entry = new Function("require","__dirname","process","module","exports",read("main.cjs"));
  entry(fakeRequire,source,platform,{exports:{}},{});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await invoke("status")).state,"stopped");
  await assert.rejects(invoke("lookup",""),/Start your local node/);
  const options={mode:"mine",cutoff:84,beneficiary:"0x"+"11".repeat(20),gpus:["GPU-12345678-abcd-1234-abcd-123456789abc"]};
  await assert.rejects(invoke("start",{...options,cutoff:85}),/cutoff/);
  assert.equal((await invoke("start",options)).canceled,true);
  assert.equal(child,undefined);
  assert.equal(prompt.defaultId,0);
  assert.equal(prompt.cancelId,0);
  for (const field of [options.beneficiary,"RasterPool","84",options.gpus[0]]) assert.ok(prompt.detail.includes(field));
  assert.match(prompt.detail,/statistics sharing is off/);
  assert.equal((await invoke("start",{...options,reportMining:true})).canceled,true);
  assert.equal(child,undefined);
  for (const text of ["explorer.rasterchain.org","aggregate attempts","strong results","IP address","No wallet address or device IDs","random ID"]) assert.ok(prompt.detail.includes(text));
  answer=1;
  await invoke("start",options);
  assert.ok(!args.includes("--report-mining"));
  assert.ok(args.includes("--pool") && args.includes(options.beneficiary));
  assert.equal((await invoke("stop")).state,"stopped");
  await invoke("start",{...options,pool:false,reportMining:true});
  assert.equal(args.filter(a=>a==="--report-mining").length,1);
  assert.equal((await invoke("status")).reportMining,true);
  assert.match(prompt.detail,/^Solo\n/);
  assert.ok(args.includes("--pool=false") && !args.includes("--pool"));
  await invoke("stop");
  assert.equal((await invoke("status")).reportMining,false);
  await invoke("start",{...options,pool:true,reportMining:"true"});
  assert.ok(!args.includes("--report-mining"));
  assert.match(prompt.detail,/statistics sharing is off/);
  assert.match(prompt.detail,/^RasterPool\n/);
  assert.ok(args.includes("--pool") && !args.includes("--pool=false"));
  await invoke("stop");
  await invoke("start",{mode:"node",reportMining:true});
  assert.ok(!args.includes("--report-mining"));
  await invoke("stop");
  const records=await invoke("sessions","list");
  assert.deepEqual(records.sessions.map(row=>row.mode),["RasterPool","Solo","RasterPool"]);
  assert.ok(records.sessions.every(row=>row.outcome==="stopped"));
  answer=0;
  assert.equal((await invoke("sessions","clear")).sessions.length,3);
  answer=1;
  assert.equal((await invoke("sessions","clear")).sessions.length,0);
  web.emit("render-process-gone");
  app.emit("will-quit");
  assert.equal(quits,1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,"desktop-diagnostics-v1.json"))).dirty,true);
});
