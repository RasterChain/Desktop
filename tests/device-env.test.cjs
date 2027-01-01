"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const {EventEmitter} = require("node:events");
const fs = require("node:fs");
const {createRequire} = require("node:module");
const os = require("node:os");
const path = require("node:path");

// Exercise the Windows IPC handlers on the CPU test host. APP_ASAR selects
// the exact packaged entry instead of its unbundled source.
test("Windows driver environment reaches inventory and node without shell secrets", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"raster-device-env-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source = path.resolve(__dirname,"../app");
  const local = createRequire(path.join(source,"main.cjs"));
  const archive = process.env.APP_ASAR;
  const read = name => archive ?
    createRequire(require.resolve("../build/package.json"))("@electron/asar").extractFile(archive,name).toString() :
    fs.readFileSync(path.join(source,name),"utf8");
  const profile = JSON.parse(read("package.json"));
  const core = path.join(root,"rasterchain-core.exe");
  const dummy = "inert test fixture";
  fs.writeFileSync(core,dummy);
  if (archive) assert.match(profile.coreSha256,/^[0-9a-f]{64}$/);
  profile.coreSha256 = createHash("sha256").update(dummy).digest("hex");

  const required = {
    SystemRoot:"C:\\Windows", WINDIR:"C:\\Windows", SystemDrive:"C:",
    ProgramFiles:"C:\\Program Files", ProgramW6432:"C:\\Program Files",
    ProgramData:"C:\\ProgramData", ALLUSERSPROFILE:"C:\\ProgramData"
  };
  const env = {...required, Path:"C:\\untrusted", PATH:"C:\\untrusted",
    NODE_OPTIONS:"--test", GITHUB_TOKEN:"fixture-secret", AWS_SECRET_ACCESS_KEY:"fixture-secret"};
  const platform = Object.assign(new EventEmitter(),{platform:"win32",env,resourcesPath:root,
    execPath:path.join(root,"RasterChain.exe")});
  function checkEnvironment(options) {
    assert.equal(options.shell,false);
    assert.equal(options.windowsHide,true);
    for (const [key,value] of Object.entries(required)) assert.equal(options.env[key],value,key);
    assert.equal(options.env.Path,"C:\\Windows\\System32;C:\\Windows");
    assert.deepEqual(Object.keys(options.env).filter(key=>/^path$/i.test(key)),["Path"]);
    for (const key of ["GITHUB_TOKEN","AWS_SECRET_ACCESS_KEY","NODE_OPTIONS"]) {
      assert.equal(Object.hasOwn(options.env,key),false,key);
    }
  }

  const handlers = new Map();
  const web = Object.assign(new EventEmitter(),{isDestroyed:()=>false,setWindowOpenHandler(){},send(){},
    mainFrame:{url:"rasterapp://desktop/index.html"}});
  const invoke = (name,input)=>handlers.get("raster:"+name)({sender:web,senderFrame:web.mainFrame},input);
  const app = Object.assign(new EventEmitter(),{setName(){},setAppUserModelId(){},enableSandbox(){},
    disableHardwareAcceleration(){},commandLine:{appendSwitch(){}},requestSingleInstanceLock:()=>true,
    whenReady:()=>Promise.resolve(),getPath:()=>root,quit(){},isPackaged:false});
  const electron = {app,protocol:{registerSchemesAsPrivileged(){}},Menu:{setApplicationMenu(){}},
    powerMonitor:new EventEmitter(),ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},
    dialog:{showErrorBox(){assert.fail("startup failed");}},
    session:{fromPartition:()=>({protocol:{handle(){}},webRequest:{onBeforeRequest(){}},
      setPermissionCheckHandler(){},setPermissionRequestHandler(){},on(){}})},
    BrowserWindow:class extends EventEmitter {webContents=web;isDestroyed(){return false;}loadURL(){}}
  };
  const id = "GPU-12345678-abcd-1234-abcd-123456789abc";
  const scans = [], starts = [];
  const children = {
    execFile(file,args,options,done) {
      scans.push({file,args,options});
      if (scans.length===1) setImmediate(done,null,id+", Synthetic NVIDIA, 8192, 65\r\n","");
      else {
        const detail = "Failed to initialize NVML: Unknown Error\r\n";
        setImmediate(done,Object.assign(Error("driver query failed"),{code:255}),
          scans.length===2 ? detail : "",scans.length===3 ? detail : "");
      }
      return new EventEmitter();
    },
    spawn(file,args,options) {
      starts.push({file,args,options});
      const child = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(),{end:()=>setImmediate(()=>child.emit("close",0))});
      child.stderr = Object.assign(new EventEmitter(),{setEncoding(){return this;}});
      return child;
    }
  };
  function fakeRequire(name) {
    if (name==="electron") return electron;
    if (name==="./package.json") return profile;
    if (name==="node:child_process" || name==="child_process") return children;
    if (/^(node:)?https?$/.test(name)) {
      const forbid = ()=>assert.fail("network access");
      return {request:forbid,get:forbid};
    }
    return local(name);
  }
  const entry = new Function("require","__dirname","process","module","exports",read("main.cjs"));
  entry(fakeRequire,source,platform,{exports:{}},{});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(scans.length,0);
  assert.deepEqual(await invoke("devices"),[{id,model:"Synthetic NVIDIA",memoryMiB:8192,temperatureC:65}]);
  for (const stream of ["stdout","stderr"]) {
    await assert.rejects(invoke("devices"),error=>{
      assert.match(error.message,/NVML/i,stream);
      assert.doesNotMatch(error.message,/Unknown Error|fixture-secret/i);
      return true;
    });
  }
  assert.equal(scans.length,3);
  for (const scan of scans) {
    assert.equal(scan.file,"C:\\Windows\\System32\\nvidia-smi.exe");
    assert.ok(scan.args.includes("--query-gpu=uuid,name,memory.total,temperature.gpu"));
    checkEnvironment(scan.options);
  }
  assert.equal(starts.length,0);
  await invoke("start",{mode:"node"});
  assert.equal(starts.length,1);
  assert.equal(starts[0].file,core);
  assert.equal(starts[0].args[0],"node");
  checkEnvironment(starts[0].options);
  assert.equal((await invoke("stop")).state,"stopped");
  app.emit("will-quit");
});
