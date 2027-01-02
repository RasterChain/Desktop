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
  assert.equal(profile.version,"1.0.8");
  const dummy = "inert child";
  fs.writeFileSync(path.join(root,"rasterchain-core"),dummy);
  if (archive) assert.match(profile.coreSha256,/^[0-9a-f]{64}$/);
  profile.coreSha256 = createHash("sha256").update(dummy).digest("hex");
  const handlers = new Map();
  const progress=[];
  const web = Object.assign(new EventEmitter(),{isDestroyed:()=>false,setWindowOpenHandler(){},
    send(name,payload){ if(name==="raster:closing") progress.push(structuredClone(payload)); },
    mainFrame:{url:"rasterapp://desktop/index.html"}});
  const event = {sender:web,senderFrame:web.mainFrame};
  const invoke = (name,input)=>handlers.get("raster:"+name)(event,input);
  let answer=0, prompt, child, args, quits=0;
  const app = Object.assign(new EventEmitter(),{setName(){},enableSandbox(){},disableHardwareAcceleration(){},
    commandLine:{appendSwitch(){}},requestSingleInstanceLock:()=>true,whenReady:()=>Promise.resolve(),
    getPath:()=>root,quit(){
      let prevented=false;
      app.emit("before-quit",{preventDefault(){prevented=true;},get defaultPrevented(){return prevented;}});
      if (!prevented) {quits++; app.emit("will-quit");}
    }});
  let copied,publicIP="0.0.0.0",lookups=0;
  const electron = {clipboard:{writeText:value=>{copied=value;}},protocol:{registerSchemesAsPrivileged(schemes){assert.equal(schemes[0].scheme,"rasterapp");}},app,Menu:{setApplicationMenu(){}},powerMonitor:new EventEmitter(),
    ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},
    dialog:{showMessageBox:async (_,options)=>{prompt=options;return {response:answer};},
      showErrorBox(){assert.fail("startup failed");}},
    session:{fromPartition:()=>({protocol:{handle(scheme){assert.equal(scheme,"rasterapp");}},webRequest:{onBeforeRequest(){}},setPermissionCheckHandler(){},setPermissionRequestHandler(){},on(){}})},
    BrowserWindow:class extends EventEmitter {
      webContents=web;
      visible=true;
      isDestroyed(){return false;}
      isVisible(){return this.visible;}
      isMinimized(){return false;}
      show(){this.visible=true;}
      hide(){this.visible=false;}
      restore(){this.show();}
      focus(){}
      loadURL(){}
    }
  };
  const platform = Object.assign(new EventEmitter(),{platform:"linux",resourcesPath:root,env:{}});
  const genesis="0xa985b5600739efbcbf66ae28f0d80a99be407e1610acc463a15b3b3a9af2d5fb";
  const rpcCalls=[],writes=[];
  const network={selfKey:"6a5f38eece9257d2347d3133bca0ffc50a486d75fb05f4f8c0f55d7409eb59de944910b480da7c1279e9c6817408f2922f7ac638dd5c4cc7c758d79aeca8123a",selfId:"1".repeat(64),listening:true,port:30303,peers:[
    {id:"2".repeat(64),address:"192.0.2.2:30303",source:"incoming",height:12,inbound:true,version:2,synced:false,connectedSeconds:15}
  ]};
  let sample=null, chain="0xb2d4";
  const fakeHTTP = {request(options,accept) {
    const request=new EventEmitter();
    request.end=body=>{
      const {method,params,id}=JSON.parse(body);
      rpcCalls.push({host:options.host,port:options.port,method,params});
      const result={
        eth_chainId:chain, net_peerCount:"0x2", eth_syncing:false,
        eth_getBlockByNumber:{number:"0x0",hash:genesis,transactions:[],timestamp:"0x0",parentHash:"0x"+"0".repeat(64)},
        xrc_peerStatus:network,xrc_miningStatus:sample
      }[method];
      const reply=result===undefined ? {error:{code:-32601,message:"Method not found"}} : {result};
      setImmediate(()=>{
        const response=Object.assign(new EventEmitter(),{statusCode:200,setEncoding(){return this;}});
        accept(response);
        response.emit("data",JSON.stringify({jsonrpc:"2.0",id,...reply}));
        response.emit("end");
      });
    };
    return request;
  }};
  const sampleCalls=()=>rpcCalls.filter(r=>r.method==="xrc_miningStatus");
  const fakeRequire = name => {
    if (name==="electron") return electron;
    // Electron 45.8.3 does not expose secp256k1 through node:crypto.
    if (name==="node:crypto" || name==="crypto") return {...require(name),ECDH:{
      convertKey(...args) {
        if (args[1]==="secp256k1") throw Error("Failed to get EC_GROUP");
        return require(name).ECDH.convertKey(...args);
      }
    }};
    if (name==="./package.json") return profile;
    if (name==="node:child_process") return {execFile:()=>assert.fail("hardware access"),spawn:(_,a)=>{
      args=a;
      child = new EventEmitter();
      const proc=child;
      proc.kill=()=>assert.fail("A normal shutdown must not kill the client");
      proc.stdin = Object.assign(new EventEmitter(),{writable:true,write(data,cb){writes.push(data);cb();},end(bytes){
        assert.deepEqual(bytes,Buffer.from([1]));
        assert.ok(!this.writableEnded);
        this.writableEnded=true;
        setImmediate(()=>proc.emit("close",0));
      }});
      child.stderr = Object.assign(new EventEmitter(),{setEncoding(){return this;}});
      return child;
    }};
    if (name==="node:http") return fakeHTTP;
    if (name==="node:https") return {Agent:require(name).Agent,request(url,opts,callback){
      assert.equal(url,"https://api.ipify.org/");
      assert.equal(opts.method,"GET");
      lookups++;
      return Object.assign(new EventEmitter(),{end(){
        const reply=Object.assign(new EventEmitter(),{statusCode:200,destroy(){}});
        callback(reply);
        reply.emit("data",Buffer.from(publicIP));
        reply.emit("end");
      }});
    }};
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
  const second="GPU-87654321-abcd-1234-abcd-123456789abc";
  await invoke("start",{...options,gpus:[...options.gpus,second],cutoff:78,incoming:true});
  assert.equal(args[args.indexOf("--listen")+1],"0.0.0.0:30303");
  assert.equal(args.filter(x=>x==="--peer").length,2);
  const other=args[args.lastIndexOf("--peer")+1].replace("15.235.162.235:30304","192.0.2.2:30303");
  const address=args[args.indexOf("--peer")+1].replace("15.235.162.235","192.0.2.2");
  for (const ip of ["0.0.0.0","224.0.0.1","[::]","[ff02::1]","[::ffff:224.0.0.1]"]) {
    await assert.rejects(invoke("peer",{action:"validate",peers:[address.replace("192.0.2.2",ip)]}),/numeric IP/);
  }
  await assert.rejects(invoke("peer",{action:"validate",peers:[address.replace(/[a-f0-9]{128}/,"0".repeat(128))]}),/Invalid peer public key/);
  await assert.rejects(invoke("peer",{action:"validate",peers:[address,other]}),/IP and port combination/);
  await assert.rejects(invoke("peer",{action:"validate",peers:[address,address]}),/different public key/);
  await assert.rejects(invoke("peer",{action:"validate",peers:[address+"\n-abc"]}),/numeric IP/);
  assert.ok(!args.includes("--report-mining"));
  assert.ok(args.includes("--pool") && args.includes(options.beneficiary));
  assert.equal((await invoke("status")).mining,null);
  assert.equal(rpcCalls.length,0);
  child.stderr.emit("data","Local RPC ready\n");
  const firstGPU={id:options.gpus[0],state:"mining",temperatureC:65,hashesPerSecond:12.5};
  const secondGPU={id:second,state:"preparing",temperatureC:null,hashesPerSecond:null};
  const valid={phase:"mining",devices:[firstGPU,secondGPU],elapsedSeconds:42,hashesPerSecond:12.5};
  sample={...valid,cutoff:99,extra:"ignore",devices:[secondGPU,{...firstGPU,id:firstGPU.id.toUpperCase(),extra:"ignore"}]};
  const [one,two]=await Promise.all([invoke("status"),invoke("status")]);
  assert.deepEqual(one.mining,{...valid,cutoff:78});
  assert.deepEqual(two.mining,one.mining);
  assert.deepEqual(one.network,network);
  await assert.rejects(invoke("peer",{action:"copy",value:"127.0.0.1"}));
  assert.equal(lookups,0);
  for(const invalid of ["0.0.0.0","127.0.0.1","192.168.1.1","192.0.2.9","10.0.0.1","172.16.0.1","100.64.0.1","169.254.1.1","not an IP"]) {
    publicIP=invalid;
    await assert.rejects(invoke("peer",{action:"share"}),/public IPv4/);
  }
  publicIP="15.235.162.235";
  const shared=await invoke("peer",{action:"share"});
  assert.equal(shared,"enode://"+network.selfKey+"@"+publicIP+":30303?discport=0");
  await assert.rejects(invoke("peer",{action:"copy",value:shared+"x"}));
  await invoke("peer",{action:"copy",value:shared});
  assert.equal(copied,shared);
  await invoke("peer",{action:"add",value:address});
  await invoke("peer",{action:"remove",value:address});
  await invoke("peer",{action:"disconnect",value:network.peers[0].id});
  await assert.rejects(invoke("peer",{action:"disconnect",value:"1".repeat(64)}));
  await assert.rejects(invoke("peer",{action:"add",value:address+"\n-abc"}));
  assert.deepEqual(writes,["+"+address+"\n","-"+address+"\n","-"+network.peers[0].id+"\n"]);
  assert.deepEqual(sampleCalls(),[{host:"127.0.0.1",port:18545,method:"xrc_miningStatus",params:[]}]);
  for (const invalid of [
    {phase:"unknown"}, {elapsedSeconds:-1}, {hashesPerSecond:-1},
    {devices:[firstGPU]}, {devices:[firstGPU,firstGPU]},
    {devices:[firstGPU,{...secondGPU,id:"GPU-11111111-abcd-1234-abcd-123456789abc"}]},
    {devices:[firstGPU,{...secondGPU,state:"untrusted\ntext"}]},
    {devices:[firstGPU,{...secondGPU,temperatureC:126}]},
    {devices:[firstGPU,{...secondGPU,hashesPerSecond:"1"}]}
  ]) {
    sample={...valid,...invalid};
    const state=await invoke("status");
    assert.equal(state.state,"running");
    assert.equal(state.mining,null);
  }
  sample=valid;
  chain="0x1";
  assert.equal((await invoke("status")).mining,null);
  chain="0xb2d4";
  assert.ok((await invoke("status")).mining);
  const inFlight=invoke("status");
  const stopping=invoke("stop");
  assert.equal((await invoke("status")).mining,null);
  assert.equal((await inFlight).mining,null);
  assert.equal((await stopping).state,"stopped");
  assert.ok(child.stdin.writableEnded);
  assert.ok(progress.some(p=>p.title==="Stopping safely" && p.rows.some(row=>row.state==="pending")));
  assert.equal((await invoke("status")).mining,null);
  await invoke("start",{...options,pool:false,reportMining:true});
  assert.ok(!args.includes("--listen"));
  assert.equal(args.filter(a=>a==="--report-mining").length,1);
  assert.equal((await invoke("status")).reportMining,true);
  assert.match(prompt.detail,/^Solo\n/);
  assert.ok(args.includes("--pool=false") && !args.includes("--pool"));
  sample=undefined; // Older CLI has no optional status method.
  child.stderr.emit("data","Local RPC ready\n");
  const count=sampleCalls().length;
  assert.equal((await invoke("status")).mining,null);
  assert.equal((await invoke("status")).state,"running");
  assert.equal(sampleCalls().length,count+1);
  await invoke("stop");
  assert.equal((await invoke("status")).reportMining,false);
  await invoke("start",{...options,pool:true,reportMining:"true"});
  assert.ok(!args.includes("--report-mining"));
  assert.match(prompt.detail,/statistics sharing is off/);
  assert.match(prompt.detail,/^RasterPool\n/);
  assert.ok(args.includes("--pool") && !args.includes("--pool=false"));
  child.stderr.emit("data","Local RPC ready\n");
  sample={...valid,phase:"paused",devices:[{...secondGPU,id:firstGPU.id,state:"paused"}],hashesPerSecond:null};
  assert.deepEqual((await invoke("status")).mining,{...sample,cutoff:84});
  await invoke("stop");
  await invoke("start",{mode:"node",incoming:false,peers:[address],official:false});
  assert.equal(args.filter(x=>x==="--peer").length,1);
  assert.ok(args.includes(address) && !args.includes("--listen"));
  await invoke("stop");
  await invoke("start",{mode:"node",reportMining:true,incoming:true});
  assert.equal(args[args.indexOf("--listen")+1],"0.0.0.0:30303");
  assert.equal(args[args.indexOf("--rpc")+1],"127.0.0.1:18545");
  assert.equal(args.filter(x=>x==="--peer").length,2);
  assert.ok(!args.includes("--report-mining"));
  child.stderr.emit("data","Local RPC ready\n");
  const beforeNode=sampleCalls().length;
  const standalone=await invoke("status");
  assert.equal(standalone.state,"running");
  assert.equal(standalone.mining,null);
  assert.equal(sampleCalls().length,beforeNode);
  await invoke("stop");
  const records=await invoke("sessions","list");
  assert.deepEqual(records.sessions.map(row=>row.mode),["RasterPool","Solo","RasterPool"]);
  assert.ok(records.sessions.every(row=>row.outcome==="stopped"));
  answer=0;
  assert.equal((await invoke("sessions","clear")).sessions.length,3);
  answer=1;
  assert.equal((await invoke("sessions","clear")).sessions.length,0);
  web.emit("render-process-gone");
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(quits,1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,"desktop-diagnostics-v1.json"))).dirty,true);
});
