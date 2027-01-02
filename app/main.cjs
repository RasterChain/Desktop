"use strict";

const {app, safeStorage, Tray, BrowserWindow, Menu, session, ipcMain, shell, dialog, clipboard, powerMonitor} = require("electron");
const {openDiagnostics} = require("./diagnostics.cjs");
let historyStore, diagnostics, interrupted = false, confirming = false;
const {createSettings} = require("./settings.cjs");
const {createUpdates,releasesURL} = require("./updates.cjs");
const {createVault} = require("./vault.cjs");
// The first wallet state only reads the local profile. Avoid initializing the
// signing and RPC libraries until a user action actually needs them.
let transferClient;
function transfers() {
  return transferClient ??= require("./transfers.cjs").createTransfers();
}
const payments = {
  balance: (...args) => transfers().balance(...args),
  review: (...args) => transfers().review(...args),
  receipt: (...args) => transfers().receipt(...args),
  send: (...args) => transfers().send(...args)
};
const {spawn, execFile} = require("node:child_process");
const {createHash} = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const {isIP} = require("node:net");
const path = require("node:path");
const {protocol} = require("electron");
protocol.registerSchemesAsPrivileged([{scheme:"rasterapp", privileges:{standard:true, secure:true}}]);
const profile = require("./package.json");
const windows = process.platform === "win32";
const {createCliUpdates}=require("./cli-updates.cjs");
let cliUpdates;
const core = path.join(process.resourcesPath, "rasterchain-core" + (windows ? ".exe" : ""));
const peer = "enode://a6a01db97d095bc84a950cec56e0dd42d634c35826eb597e2762c8549a4a583c6dd4cfe181ff8ab6efa4a1aa7febf43be659ab903eeb6c2b236bdd727fc426bb@15.235.162.235:30303?discport=0";
const rpcPort = 18545;
const page = name => "rasterapp://desktop/" + name;
const index = page("index.html");
const uuid = /^GPU-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
// Leave unrelated shell credentials and runtime overrides out of both children.
const childEnv = {};
for (const name of ["SystemRoot", "WINDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
                    "TEMP", "TMP", "HOME", "TMPDIR", "XDG_CACHE_HOME", "LANG"]) {
  if (process.env[name]) childEnv[name] = process.env[name];
}

if (windows) {
  // NVML initialization needs Windows installation paths. Do not inherit
  // the user's executable search list, app credentials or CLI overrides.
  for (const name of ["ProgramFiles","ProgramW6432","ProgramData","ALLUSERSPROFILE","SystemDrive"]) {
    if (process.env[name]) childEnv[name]=process.env[name];
  }
  childEnv.Path="C:\\Windows\\System32;C:\\Windows";
}

app.setName(profile.productName);
if (windows) app.setAppUserModelId(profile.userModelId);
app.enableSandbox();
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("no-proxy-server");
app.commandLine.appendSwitch("host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1");

let win, active, inventory, inventoryDrained, requestQuit, quitting = false, allowExit = false;
const status = {state: "stopped", mode: "node", height: null, mining: null, logs: [], error: null};

function deviceID(value) {
  if (typeof value !== "string" || !uuid.test(value) || !/[1-9a-f]/i.test(value.slice(4))) {
    throw new Error("Select a valid NVIDIA GPU UUID.");
  }
  return "GPU-" + value.slice(4).toLowerCase();
}

// Only the explicit inventory button reaches this command. Never search PATH
// or start a miner when a device is detected.
function devices() {
  if (inventory) throw new Error("A device scan is already running.");
  const smi = windows ? "C:\\Windows\\System32\\nvidia-smi.exe" : "/usr/bin/nvidia-smi";
  const args = ["--query-gpu=uuid,name,memory.total,temperature.gpu", "--format=csv,noheader,nounits"];
  return new Promise((resolve, reject) => {
    inventory = execFile(smi, args, {env: childEnv, windowsHide: true, shell: false, timeout: 3000, maxBuffer: 32768}, (err, text, stderr) => {
      inventory = null;
      inventoryDrained?.();
      if (err) {
        const code=err.code;
        const message=err.killed ? "NVIDIA device detection timed out. Wait a moment and retry." :
          code==="ENOENT" ? "nvidia-smi was not found. Check the NVIDIA driver installation." :
          code==="EACCES" || code==="EPERM" ? "Windows or Linux denied access to nvidia-smi." :
          /failed to initialize NVML/i.test(String(text)+" "+String(stderr)) ?
          "The NVIDIA driver could not initialize NVML. Restart Desktop and check the driver if this continues." :
          "NVIDIA inventory failed"+(Number.isInteger(code)?" (exit "+code+")":"")+". Check the driver and retry.";
        return reject(new Error(message));
      }
      try {
        const ids = new Set();
        const rows = text.trim() ? text.trim().split(/\r?\n/) : [];
        resolve(rows.map(line => {
          const m = line.match(/^([^,]+),\s*(.{1,130}),\s*(\d+),\s*([^,]+)$/);
          if (!m) throw new Error();
          const id = deviceID(m[1]);
          const model = m[2].trim().replace(/^"(.*)"$/, "$1").replace(/""/g, '"');
          const memoryMiB = Number(m[3]);
          if (ids.has(id) || !/^[ -~]{1,128}$/.test(model) || !Number.isSafeInteger(memoryMiB) || memoryMiB <= 0) {
            throw new Error();
          }
          ids.add(id);
          const temp = /^\d{1,3}$/.test(m[4]) ? Number(m[4]) : null;
          const temperatureC = Number.isInteger(temp) && temp > 0 && temp <= 125 ? temp : null;
          return {id, model, temperatureC, memoryMiB};
        }));
      } catch {
        reject(new Error("The NVIDIA device list could not be verified."));
      }
    });
  });
}

const backupPeer="enode://6a5f38eece9257d2347d3133bca0ffc50a486d75fb05f4f8c0f55d7409eb59de944910b480da7c1279e9c6817408f2922f7ac638dd5c4cc7c758d79aeca8123a@15.235.162.235:30304?discport=0";
function validPeer(endpoint) {
  if (typeof endpoint!=="string" || endpoint.length>300 || /\s/.test(endpoint)) throw Error("Use a RasterChain enode with a numeric IP and port.");
  const parsed = endpoint.match(/^enode:\/\/[0-9a-fA-F]{128}@(?:\[([:0-9a-fA-F.]+)\]|([\d.]+)):(\d{1,5})(?:\?discport=0)?$/);
  if (!parsed || (parsed[1] ? isIP(parsed[1]) !== 6 : isIP(parsed[2]) !== 4) ||
      Number(parsed[3]) < 1 || Number(parsed[3]) > 65535) {
    throw new Error("Use a RasterChain enode with a numeric IP and port.");
  }
  const key=endpoint.slice(8,136).toLowerCase();
  // Electron's crypto backend lacks secp256k1. Validate the full public point with ethers.
  try { require("ethers").SigningKey.computePublicKey("0x04"+key,true); }
  catch { throw Error("Invalid peer public key. Check the enode address in Node → Peers."); }
  let ip=parsed[2] || new URL("http://["+parsed[1]+"]").hostname.slice(1,-1);
  const mapped=ip.match(/^::ffff:([a-f0-9]+):([a-f0-9]+)$/);
  if(mapped) ip=mapped.slice(1).flatMap(s=>[parseInt(s,16)>>8,parseInt(s,16)&255]).join(".");
  if(ip==="0.0.0.0" || ip==="::" || /^ff[0-9a-f]{2}:|^(22[4-9]|23[0-9])\./.test(ip)) {
    throw Error("Use a RasterChain enode with a numeric IP and port.");
  }
  return {key,endpoint:ip+"|"+Number(parsed[3])};
}
function peerList(options) {
  const custom=options.peers ?? (options.peer ? [options.peer] : []);
  if (!Array.isArray(custom) || custom.length>8) throw Error("Choose up to eight peers including official seeds.");
  const list=(options.official ?? !custom.length) ? [peer,backupPeer,...custom] : custom;
  if (list.length>8) throw Error("Choose up to eight peers including official seeds.");
  const rows=list.map(validPeer);
  if (options.official===false && list.some(address=>address.toLowerCase().split("?")[0]===peer.split("?")[0])) {
    throw Error("Remove the archive address and turn on official seeds to use that peer.");
  }
  if (new Set(rows.map(r=>r.key)).size!==rows.length) throw Error("Each peer must have a different public key.");
  if (new Set(rows.map(r=>r.endpoint)).size!==rows.length) throw Error("Each peer must have a different IP and port combination.");
  if (status.network && rows.some(r=>require("ethers").keccak256("0x"+r.key).slice(2)===status.network.selfId)) throw Error("You cannot add this node as its own peer.");
  return list;
}
// Only the fixed IPv4 lookup endpoint receives a request. No peer or wallet data is sent.
function lookupIPv4(signal) {
  return new Promise((resolve,reject)=>{
    const fail=()=>reject(Error("Could not detect a public IPv4 address."));
    const req=require("node:https").request("https://api.ipify.org/",{
      method:"GET",agent:require("./transport.cjs").publicAgent(),signal
    },response=>{
      response.on("error",fail);
      if(response.statusCode!==200){response.destroy();return fail();}
      let raw="";
      response.on("data",part=>{
        raw+=part;
        if(raw.length>32){response.destroy();fail();}
      });
      response.on("end",()=>{
        const ip=raw.trim();
        if(isIP(ip)!==4) return fail();
        const [a,b,c]=ip.split(".").map(Number);
        if([0,10,127].includes(a)||a>=224||(a===100&&b>=64&&b<=127)||
          (a===169&&b===254)||(a===172&&b>=16&&b<=31)||
          (a===192&&(b===168||(b===0&&(c===0||c===2))||(b===88&&c===99)))||
          (a===198&&(b===18||b===19||(b===51&&c===100)))||
          (a===203&&b===0&&c===113)) return fail();
        resolve(ip);
      });
    });
    req.on("error",fail);
    req.end();
  });
}

async function controlPeer(request) {
  if (request?.action==="validate") { peerList(request); return; }
  const run=active;
  const unavailable="Peer controls are unavailable. Wait for the local node or restart it.";
  if (!run?.ready || !run.peerControls || run.stopping || !run.proc.stdin?.writable || run.pendingPeer) throw Error(unavailable);
  const {action,value}=request || {};
  if (action==="share" || action==="copy") {
    if (!status.network?.listening) throw Error(unavailable);
    const {selfKey,port}=status.network;
    if(action==="copy"){
      if(!run.enode || value!==run.enode || !value.startsWith("enode://"+selfKey+"@")) throw Error(unavailable);
      clipboard.writeText(run.enode);
      return;
    }
    if(!run.ipRequest){
      run.ipAbort=new AbortController();
      run.enode=null;
      run.ipRequest=lookupIPv4(AbortSignal.any([run.ipAbort.signal,AbortSignal.timeout(6000)]))
        .finally(()=>{run.ipRequest=null;});
    }
    const ip=await run.ipRequest;
    if(active!==run || run.stopping || !status.network?.listening ||
       status.network.selfKey!==selfKey || status.network.port!==port) throw Error(unavailable);
    const enode="enode://"+selfKey+"@"+ip+":"+port+"?discport=0";
    validPeer(enode);
    run.enode=enode;
    return enode;
  }
  if (action==="disconnect") {
    if (typeof value!=="string" || !/^[0-9a-f]{64}$/.test(value) || !status.network?.peers.some(row=>row.id===value)) throw Error(unavailable);
  } else if (action==="add" || action==="remove") validPeer(value);
  else throw Error(unavailable);
  run.pendingPeer=true;
  try {
    await new Promise((resolve,reject)=>run.proc.stdin.write((action==="add"?"+":"-")+value+"\n",error=>error?reject(Error(unavailable)):resolve()));
  } finally {run.pendingPeer=false;}
}

function argumentsFor(options, dir) {
  const {mode, beneficiary, gpus, cutoff, pool} = options || {};
  if (mode !== "node" && mode !== "mine") throw new Error("Choose node or miner.");
  const args = [mode, "--parent-pipe", "--datadir", dir, "--rpc", "127.0.0.1:" + rpcPort];
  const endpoints=peerList(options);
  if (!endpoints.length && options.incoming!==true) throw Error("Enable incoming connections or add a peer before starting.");
  for (const address of endpoints) args.push("--peer",address);
  if (options.incoming===true) args.push("--listen","0.0.0.0:30303");
  if (mode === "node") return args;
  if (typeof beneficiary !== "string" || !/^0x(?!0{40}$)[a-fA-F0-9]{40}$/.test(beneficiary)) {
    throw new Error("Enter a nonzero public payout address beginning with 0x.");
  }
  if (!Array.isArray(gpus) || !gpus.length || gpus.length > 64) throw new Error("Select one or more GPUs.");
  const ids = Array.from(gpus, deviceID);
  if (new Set(ids).size !== ids.length) throw new Error("Each GPU can only be selected once.");
  if (!Number.isInteger(cutoff) || cutoff < 2 || cutoff > 84 || typeof pool !== "boolean") {
    throw new Error("Use a cutoff from 2 to 84°C and choose solo or pool.");
  }
  args.push("--beneficiary", beneficiary, "--gpu", ids.join(","), "--cutoff", String(cutoff));
  args.push(pool ? "--pool" : "--pool=false");
  if (options.reportMining === true) args.push("--report-mining");
  return args;
}

// The packager pins the exact platform executable in the application manifest.
function verifyCore(core,expectedHash) {
  if (!/^[0-9a-f]{64}$/.test(expectedHash) || !fs.lstatSync(core).isFile()) throw new Error();
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const file = fs.openSync(core, "r");
  try {
    let n;
    while ((n = fs.readSync(file, buf, 0, buf.length, null))) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(file);
  }
  if (hash.digest("hex") !== expectedHash) throw new Error();
}

function logLine(run, line) {
  if (run !== active) return;
  const message = line.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 500);
  if (!message) return;
  if (message.endsWith("Local RPC ready")) run.ready = true;
  if (message.includes("Miner waiting for")) status.phase = "Waiting for peer";
  if (message.endsWith("Preparing GPU dataset")) status.phase = "Preparing GPUs";
  if (message.endsWith("GPU worker ready")) status.phase = "GPU worker ready";
  status.logs.push(message);
  if (status.logs.length > 100) status.logs.shift();
}

async function start(options) {
  if (confirming) throw Error("Finish the mining confirmation first.");
  if (active) throw new Error("Stop the current client first.");
  const dir = path.join(app.getPath("userData"), "chain-45780");
  if (options?.mode === "mine" && options.pool === undefined) options = {...options, pool:true};
  const args = argumentsFor(options, dir);
  if (options.mode === "mine") {
    let address;
    try { address = require("ethers").getAddress(options.beneficiary); }
    catch { throw Error("Check the payout address capitalization and checksum."); }
    confirming = true;
    try {
      const {response} = await dialog.showMessageBox(win, {
        type: "question", title: "Confirm mining payout", message: "Start mining on RasterChain Mainnet 45780?",
        detail: [options.pool ? "RasterPool" : "Solo", "Payout to " + address,
          options.incoming===true ? "Incoming peers on TCP 30303" : "Outbound connections only",
          "Selected GPUs", ...options.gpus, "Sampled cutoff " + options.cutoff + " °C",
          "Check the full address. Mining consumes electricity and generates heat.",
          options.reportMining === true ? "Share mining statistics for this run. About once a minute, the miner sends aggregate attempts, expected and found strong results, mining mode, chain ID, reporting interval, sequence number and a random ID for this run to explorer.rasterchain.org. Figures are self-reported. No wallet address or device IDs are sent. The service sees your IP address." : "Mining statistics sharing is off."].join("\n"),
        buttons: ["Cancel", "Start mining"], defaultId: 0, cancelId: 0, noLink: true
      });
      if (response !== 1 || quitting || win.isDestroyed()) return {...status, canceled: true};
    } finally { confirming = false; }
  }
  const kind = options.mode === "mine" ? "miner" : "node";
  Object.assign(status, {reportMining:options.mode==="mine" && options.reportMining===true, mining:null, network:null, health:null, state: "starting", mode: options.mode, height: null, logs: [], error: null, phase: null});
  let proc,peerControls=false;
  try {
    // Select once after approval. A later update never retargets this child.
    const selected=cliUpdates.select();
    verifyCore(selected.file,selected.sha256);
    const [major,minor,patch]=String(selected.version).split(".").map(Number);
    peerControls=major>1 || (major===1 && (minor>0 || (minor===0 && patch>=7)));
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    if (!fs.lstatSync(dir).isDirectory()) throw new Error();
    proc = spawn(selected.file, args, {env: childEnv, cwd: process.resourcesPath, shell: false, windowsHide: true,
      stdio: ["pipe", "ignore", "pipe"]});
  } catch {
    status.state = "error";
    status.reportMining = false;
    diagnostics.record(kind + "-error");
    status.error = "Could not verify or start the client. Check Updates, the system keyring and data directory.";
    return status;
  }
  if (kind === "miner") historyStore.start(options);
  diagnostics.record(kind + "-start");
  const run = active = {proc, peerControls, ready: false, stopping: false,
    selection:kind === "miner" ? {ids:options.gpus.map(deviceID),cutoff:options.cutoff} : null};
  proc.stdin?.on("error", () => {
    if (active === run && run.stopping) run.reportPipeError?.();
    if (active === run && !run.stopping) status.error = "The client control pipe closed unexpectedly.";
  });
  let partial = "";
  proc.stderr?.setEncoding("utf8").on("data", text => {
    const lines = (partial + text).split("\n");
    partial = lines.pop().slice(0, 500);
    for (const line of lines) logLine(run, line);
  });
  proc.on("error", () => {
    if (active === run) status.error = "Could not control the bundled client. Check permissions and driver files.";
  });
  run.closed = new Promise(resolve => proc.once("close", (code, signal) => {
    if (active === run) {
      logLine(run, partial);
      run.ipAbort?.abort();
      active = null;
      status.mining = null;
      status.reportMining = false;
      if (kind === "miner") historyStore.finish(run.stopping && code === 0 ? "stopped" : "error");
      status.network = null;
      status.health = null;
      diagnostics.record(kind + (run.stopping && code === 0 ? "-stop" : "-error"));
      status.height = null;
      if (run.stopping && code === 0) {
        status.state = "stopped";
        status.error = null;
      } else {
        status.state = "error";
        const detail = status.logs.slice(-4).join(" ");
        status.error = run.stopping ?
          "The local client exited with an error. Check Logs before restarting." :
          /address already in use|only one usage of each socket/i.test(detail) ?
          "Port 18545 is busy. Close the other local node before starting again." :
          /no space left|disk full/i.test(detail) ?
          "The local node ran out of disk space. Free space and start it again." :
          /resource temporarily unavailable|database is locked/i.test(detail) ?
          "The local database is in use. Wait for the other node to close before restarting." :
          "The local client stopped unexpectedly. Check Logs before restarting.";
      }
    }
    resolve();
  }));
  return status;
}

async function stop() {
  const run = active;
  if (!run) return status;
  if (!run.stopping) {
    run.stopping = true;
    run.ipAbort?.abort();
    Object.assign(status, {state: "stopping", error: null, mining: null});
    // The core stops on a single control byte or EOF. Send both so shutdown
    // does not depend on when the OS releases its final pipe handle.
    try {
      if (run.proc.stdin) run.proc.stdin.end(Buffer.from([1]));
      else run.reportPipeError?.();
    } catch { run.reportPipeError?.(); }
  }
  await run.closed;
  return status;
}

function localRPC(run,method,params) {
  const valid = () => run && active === run && run.ready && !run.stopping;
  const telemetry = method === "xrc_miningStatus";
  return new Promise((resolve, reject) => {
    if (!valid()) return reject(Error());
    const body = JSON.stringify({jsonrpc:"2.0", id:1, method, params});
    const request = http.request({host:"127.0.0.1", port:rpcPort, method:"POST", agent:false,
      headers:{"Content-Type":"application/json", "Content-Length":Buffer.byteLength(body)},
      signal:AbortSignal.timeout(telemetry ? 1500 : 3000)}, response => {
      let text = "";
      response.on("error", reject);
      response.setEncoding("utf8").on("data", chunk => {
        text += chunk;
        if (text.length > (telemetry ? 32768 : 524288)) response.destroy(Error());
      });
      response.on("end", () => {
        try {
          const row = JSON.parse(text);
          if (!valid() || response.statusCode !== 200 || row.jsonrpc !== "2.0" || row.id !== 1) throw Error();
          if (telemetry && row.error?.code === -32601) run.noTelemetry = true;
          if (row.error || !Object.hasOwn(row,"result")) throw Error();
          resolve(row.result);
        } catch { reject(Error()); }
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}

function localView(run) {
  return require("./chain-view.cjs").createChainView((method,params)=>localRPC(run,method,params));
}

// Display only. Never persist device samples or use them to control the miner.
async function miningSample(run) {
  if (!run.selection || run.noTelemetry) return null;
  const {ids,cutoff} = run.selection;
  const sample = await localRPC(run,"xrc_miningStatus",[]);
  const rate = n => n === null || (Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER);
  if (!["waiting","preparing","mining","paused"].includes(sample?.phase) ||
      !Number.isSafeInteger(sample.elapsedSeconds) || sample.elapsedSeconds < 0 ||
      !rate(sample.hashesPerSecond) || !Array.isArray(sample.devices) || sample.devices.length !== ids.length) return null;
  const devices = new Map();
  for (const item of sample.devices) {
    const id = deviceID(item.id);
    const {state,temperatureC,hashesPerSecond} = item;
    if (!ids.includes(id) || devices.has(id) || !["waiting","preparing","mining","paused","unavailable"].includes(state) ||
        !rate(hashesPerSecond) || (temperatureC !== null &&
          (!Number.isInteger(temperatureC) || temperatureC < 1 || temperatureC > 125))) return null;
    devices.set(id,{id,state,temperatureC,hashesPerSecond});
  }
  return {phase:sample.phase,devices:ids.map(id=>devices.get(id)),hashesPerSecond:sample.hashesPerSecond,
    elapsedSeconds:sample.elapsedSeconds,cutoff};
}

async function lookup(query) {
  const run = active;
  if (!run?.ready || run.stopping) throw Error("Start your local node to explore blocks.");
  if (run.searching) throw Error("Wait for the current search to finish.");
  run.searching = true;
  try { return await localView(run).lookup(query); }
  finally { run.searching = false; }
}

async function readStatus() {
  const run = active;
  if (run?.ready && !run.stopping) {
    run.poll ??= Promise.all([
      localView(run).health().catch(() => null),
      miningSample(run).catch(() => null),
      run.peerControls ? localView(run).peerStatus().catch(()=>null) : null
    ]).finally(() => { run.poll = null; });
    const [health,mining,network] = await run.poll;
    if (run === active && !run.stopping) {
      status.health = health;
      status.network = health ? network : null;
      status.mining = health ? mining : null;
      status.height = health?.height ?? null;
      status.error = health ? null : "Waiting for verified local mainnet data on port 18545.";
      status.state = health ? "running" : "starting";
    }
  }
  return {...status, diagnostics:diagnostics.snapshot()};
}

function show() {
  app.on("will-quit", () => { if (!interrupted && !active) diagnostics?.close(); });
  const local = session.fromPartition("persist:rasterchain-gui", {cache: false});
  // Read the packaged renderer from the exact asset list on this session.
  const files = new Map(Object.entries({
    "index.html":"text/html; charset=utf-8", "style.css":"text/css",
    "app.js":"text/javascript", "wallet.js":"text/javascript",
    "wallet-logo.svg":"image/svg+xml", "waves.svg":"image/svg+xml", "mark.svg":"image/svg+xml", "manrope.woff2":"font/woff2"
  }).map(([name,type]) => [page(name), {name,type}]));
  local.protocol.handle("rasterapp", async request => {
    const asset = files.get(request.url);
    if (request.method !== "GET" || !asset) return new Response(null,{status:404});
    const bytes = await fs.promises.readFile(path.join(__dirname,asset.name));
    return new Response(bytes,{headers:{"Content-Type":asset.type,"Cache-Control":"no-store"}});
  });
  local.webRequest.onBeforeRequest((request, done) => done({cancel: !files.has(request.url)}));
  local.setPermissionCheckHandler(() => false);
  local.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  local.on("will-download", event => event.preventDefault());
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    title: profile.productName, width: 1200, height: 820, minWidth: 880, minHeight: 620,
    show: false, backgroundColor: "#0c1015", icon: path.join(process.resourcesPath, "mark.png"),
    webPreferences: {session: local, preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
      webviewTag: false, devTools: false, spellcheck: false, navigateOnDragDrop: false}
  });
  const web = win.webContents;
  let transferDialog = false;
  const wallet = createVault(path.join(app.getPath("userData"), "wallet-45780"), payments,
    async quote => {
      if (quitting || web.isDestroyed()) return false;
      transferDialog = true;
      try {
      const answer = await dialog.showMessageBox(win, {
        type: "question", title: "Confirm XRC transfer", message: (quote.retryHash ? "Resubmit the same transaction for " : "Send ") + quote.amount + " XRC?",
        detail: [
          "RasterChain Mainnet · 45780", "From " + quote.from, "To " + quote.to,
          "Maximum fee " + quote.fee + " XRC", "Maximum total " + quote.total + " XRC",
          "Nonce " + quote.nonce, ...(quote.retryHash ? ["Original hash " + quote.retryHash] : [])
        ].join("\n\n"),
        buttons: ["Cancel", quote.retryHash ? "Resubmit same transaction" : "Sign and send"], defaultId: 0, cancelId: 0, noLink: true
      });
      return answer.response === 1 && !quitting && !web.isDestroyed();
      } finally { transferDialog=false; }
    }, {
      locked: () => { if (!web.isDestroyed()) web.send("raster:locked"); },
      copy: address => clipboard.writeText(address),
      history: address => shell.openExternal("https://explorer.rasterchain.org/#/address/" + address),
      explorer: hash => shell.openExternal("https://explorer.rasterchain.org/#/tx/" + hash)
    });
  function lockWallet() {
    wallet.lock();
    if (!web.isDestroyed()) web.send("raster:locked");
  }
  let installing = false, walletCalls = 0;
  let kind = process.execPath === "/opt/rasterchain-desktop/RasterChain" ? "linux" : "portable";
  if (windows) {
    try {
      const marker = path.join(path.dirname(process.execPath),"desktop-installed.txt");
      if (fs.readFileSync(marker,"utf8")==="nsis") kind="windows";
    } catch {}
  }
  const updates = createUpdates({
    dir:app.getPath("userData"), current:profile.version, kind,
    releases:()=>shell.openExternal(releasesURL),
    async install(file,version,recheck) {
      if (confirming || inventory || quitting || interrupted || web.isDestroyed()) return false;
      installing=true;
      try {
        const result=await dialog.showMessageBox(win,{
          type:"question", title:"Update RasterChain Desktop",
          message:"Install Desktop "+version+"?",
          detail:"Desktop will lock the wallet, stop the node and any mining, then close. Complete the update in your system installer and reopen Desktop. Mining will stay off.",
          buttons:["Cancel","Close and install"], defaultId:0,cancelId:0,noLink:true
        });
        if (result.response!==1 || quitting || web.isDestroyed()) return false;
        return await closeSafely(async()=>{
          await recheck();
          if (interrupted || web.isDestroyed()) throw Error();
          if (kind==="windows") {
            await new Promise((resolve,reject)=>{
              const child=spawn(file,["/WAITPID="+process.pid],{shell:false,detached:true,stdio:"ignore"});
              child.once("error",reject);
              child.once("spawn",()=>{child.unref();resolve();});
            });
          } else if (kind==="linux") {
            if (await shell.openPath(file)) throw Error();
          } else throw Error();
        });
      } finally { installing=false; }
    }
  });
  cliUpdates=createCliUpdates({dir:app.getPath("userData"),platform:process.platform,storage:safeStorage,
    bundled:{file:core,version:profile.coreVersion,sha256:profile.coreSha256}});
  if (app.isPackaged) { updates.start(); cliUpdates.start(); }
  powerMonitor.on("lock-screen", lockWallet);
  powerMonitor.on("suspend", lockWallet);
  const settings=createSettings({app,win,Menu,Tray,kind,lock:()=>{if (!quitting) lockWallet();},
    timeout:minutes=>wallet.setTimeoutMinutes?.(minutes),quitting:()=>quitting,
    confirming:()=>transferDialog || confirming || installing || quitting,platform:process.platform,env:process.env,
    exe:process.execPath,icon:path.join(process.resourcesPath,"mark.png")});
  web.on("before-input-event",(_event,input)=>{if(input.type==="keyDown") wallet.activity?.();});
  web.on("did-start-loading", wallet.lock);
  web.on("destroyed", wallet.lock);
  // A Stop can become a Quit without a second signal to the same child.
  // Only the child's close event completes its rows. Time changes the copy only.
  let screen, slowTimer, closePromise, walletDrained, walletFailed=false;
  function paintClose() {
    if (!screen || web.isDestroyed()) return;
    try { web.send("raster:closing", {...screen,rows:screen.rows.map(row=>({...row}))}); }
    catch { /* The renderer may have exited. Still finish cleanup. */ }
  }

  function progress(title) {
    if (!screen) {
      screen={title,slow:false,rows:[]};
      slowTimer=setTimeout(()=>{ if (screen) {screen.slow=true;paintClose();} },10000);
    }
    screen.title=title;
    return screen;
  }

  function row(label,detail) {
    const item={label,detail,state:"pending"};
    screen.rows.push(item);
    return (state,text)=>{item.state=state;item.detail=text;paintClose();};
  }

  function drainClient() {
    const run=active;
    if (!run) return Promise.resolve(true);
    if (run.drain) return run.drain;
    const mining=run.selection && row("Mining","Stopping with the local node.");
    const cli=row("Local node (CLI)","Waiting for the client to finish writes and exit.");
    run.reportPipeError=()=>cli("error","The control pipe failed. Waiting for the client to exit.");
    paintClose();
    run.drain=stop().then(result=>{
      const ok=result.state==="stopped";
      if (mining) mining(ok?"done":"error",ok?"Mining stopped.":"The mining process exited with an error.");
      cli(ok?"done":"error",ok?"Client closed.":result.error);
      return ok;
    });
    return run.drain;
  }

  async function stopOnly() {
    if (!active) return status;
    progress("Stopping safely");
    await drainClient();
    if (!quitting && screen) {
      clearTimeout(slowTimer);
      screen.finished=true;
      paintClose();
      screen=null;
    }
    return status;
  }

  function closeSafely(launchInstaller) {
    if (quitting) return closePromise;
    quitting=true;
    const view=progress("Closing safely");
    const walletDone=row("Wallet",walletCalls?"Finishing wallet operations.":"Locking the wallet.");
    const updateDone=row("Updates","Finishing update checks and file cleanup.");
    const installer=launchInstaller && row("Installer","Waiting for a clean shutdown.");
    const scan=inventory && row("Device detection","Waiting for the current check.");
    paintClose();
    if (!interrupted && !win.isDestroyed()) {
      if (win.isMinimized?.()) win.restore?.();
      win.show?.();
      win.focus?.();
    }
    const walletReady=walletCalls ? new Promise(resolve=>{walletDrained=resolve;}) : Promise.resolve();
    const scanReady=scan ? new Promise(resolve=>{inventoryDrained=resolve;}) : Promise.resolve();
    const tasks=[
      drainClient(),
      walletReady.then(()=>{
        wallet.lock();
        walletDone(walletFailed?"error":"done",walletFailed ?
          "Wallet locked. A wallet request did not finish successfully. Check its status before retrying." : "Wallet locked.");
        return !walletFailed;
      }),
      scanReady.then(()=>{if (scan) scan("done","Device check finished.");return true;}),
      Promise.allSettled([updates,cliUpdates].map(updater=>Promise.resolve().then(()=>updater.close())))
        .then(results=>{
          const ok=results.every(r=>r.status==="fulfilled");
          updateDone(ok?"done":"error",ok?"Update checks stopped.":"Update cleanup failed.");
          return ok;
        })
    ];
    // Keep the progress view visible even when there is no running node.
    if (app.isPackaged && !interrupted) tasks.push(new Promise(resolve=>setTimeout(()=>resolve(true),600)));
    closePromise=Promise.allSettled(tasks).then(async results=>{
      let ok=results.every(r=>r.status==="fulfilled" && r.value===true);
      if (installer) {
        if (!ok || interrupted || web.isDestroyed()) {
          ok=false;
          installer("error","Installation canceled.");
        } else {
          installer("pending","Verifying the installer.");
          try {
            await launchInstaller();
            installer("done","Installer opened.");
          } catch {
            ok=false;
            installer("error","Installer could not be verified or opened.");
          }
        }
      }
      clearTimeout(slowTimer);
      if (!ok) {
        interrupted=true;
        view.error="Shutdown reported a problem. Check Logs after reopening Desktop.";
        paintClose();
        if (!web.isDestroyed() && !win.isDestroyed()) {
          try {
            await dialog.showMessageBox(win,{type:"error",title:"Closing safely",message:view.error,
              detail:view.rows.filter(r=>r.state==="error").map(r=>r.detail).join("\n"),
              buttons:["Close Desktop"],defaultId:0,cancelId:0,noLink:true});
          } catch { /* Session shutdown can destroy the parent window. */ }
        }
      }
      allowExit=true;
      app.quit();
      return ok;
    });
    return closePromise;
  }

  requestQuit=()=>closeSafely();
  function interceptClose(event) {
    if (allowExit || event.defaultPrevented) return;
    event.preventDefault();
    requestQuit();
  }
  win.on("close",interceptClose);
  win.on("query-session-end",interceptClose);
  web.on("did-finish-load",paintClose);

  web.setWindowOpenHandler(() => ({action: "deny"}));
  for (const name of ["will-navigate", "will-redirect", "will-attach-webview"]) {
    web.on(name, event => event.preventDefault());
  }
  web.on("render-process-gone", () => { interrupted = true; diagnostics.record("renderer-gone"); app.quit(); });
  for (const [name, action] of Object.entries({
    status: async () => ({...await readStatus(),updatePhase:(await updates.action("status")).phase}), start, stop:stopOnly, devices, lookup,
    peer: controlPeer,
    settings: request=>settings.action(request?.action,request?.value),
    activity: ()=>{ if(win.isFocused()) wallet.activity?.(); },
    updates: action => updates.action(action),
    cliUpdate: async action=>{
      if (action!=="restore") return cliUpdates.action(action);
      if (active || confirming || installing) throw Error("Stop the current client first.");
      if (["checking","downloading"].includes((await cliUpdates.action("status")).phase)) throw Error("Wait for the current check to finish.");
      if (active || confirming || installing || quitting) throw Error("Stop the current client first.");
      const result=await dialog.showMessageBox(win,{type:"question",title:"Restore bundled CLI",
        message:"Switch to the bundled CLI v"+profile.coreVersion+"?",
        detail:"This disables automatic CLI checks. The next start will use the original client. Your wallet and chain data stay in place.",
        buttons:["Cancel","Use bundled CLI"],defaultId:0,cancelId:0,noLink:true});
      if(result.response!==1 || active || quitting || installing || confirming) return cliUpdates.action("status");
      verifyCore(core,profile.coreSha256);
      return cliUpdates.restore();
    },
    wallet: async request => {
      walletCalls++;
      try { return await wallet.invoke(request.action, request.input); }
      catch (error) {
        if (quitting && ["create","restore","add","send","retry"].includes(request.action)) walletFailed=true;
        throw error;
      }
      finally { if (--walletCalls===0) walletDrained?.(); }
    },
    sessions:async action=>{
      if (action==="clear") {
        const choice = await dialog.showMessageBox(win,{type:"question",title:"Clear mining history",
          message:"Clear past mining sessions on this device?",detail:"Your active session and on-chain records are kept.",
          buttons:["Cancel","Clear history"],defaultId:0,cancelId:0,noLink:true});
        if (choice.response===1 && !quitting) historyStore.clear();
      }
      return historyStore.snapshot();

    },
    explorer: target=>{
      const base="https://explorer.rasterchain.org/";
      if (!target) return shell.openExternal(base);
      if (typeof target!=="string" || !/^(?:address\/0x[a-f0-9]{40}(?:\/(?:mined|rewards))?|(?:block|tx)\/0x[a-f0-9]{64}|block\/[0-9]{1,19})$/i.test(target)) throw Error();
      return shell.openExternal(base+"#/"+target);
    }
  })) {
    ipcMain.handle("raster:" + name, (event, options) => {
      if (quitting || web.isDestroyed() || event.sender !== web ||
          event.senderFrame !== web.mainFrame || event.senderFrame.url !== index) {
        throw new Error("Untrusted launcher request.");
      }
      if ((installing || active?.stopping) && !["status","updates","stop"].includes(name)) throw Error("Update in progress.");
      return action(options);
    });
  }
  win.once("ready-to-show", () => {if (quitting) paintClose(); else settings.ready(process.argv?.includes("--background"));});
  historyStore = require("./mining-history.cjs").createMiningHistory(app.getPath("userData"));
  const loading = win.loadURL(index);
  diagnostics = openDiagnostics(app.getPath("userData"));
  return loading;
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  if (!windows) {
    process.on("SIGINT", () => app.quit());
    process.on("SIGTERM", () => app.quit());
  }
  app.on("second-instance", () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
  app.on("before-quit", event => {
    if (allowExit || !requestQuit) return;
    event.preventDefault();
    requestQuit();
  });
  app.on("window-all-closed", () => app.quit());
  app.whenReady().then(show).catch(() => {
    dialog.showErrorBox("RasterChain", "Unable to open the bundled desktop interface.");
    app.quit();
  });
}
