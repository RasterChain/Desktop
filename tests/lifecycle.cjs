"use strict";

const assert = require("node:assert/strict");
const {spawn} = require("node:child_process");
const {createHash} = require("node:crypto");
const {EventEmitter, once} = require("node:events");
const fs = require("node:fs");
const {createRequire, isBuiltin} = require("node:module");
const os = require("node:os");
const path = require("node:path");
const {test} = require("node:test");
const {setTimeout: delay} = require("node:timers/promises");

const stateFile = "desktop-diagnostics-v1.json";
const dummyBinary = "RasterChain lifecycle fixture. The launcher may only spawn the inert Node child.";
const marker = (directory, name) => path.join(directory, name);

function fixtureDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rasterchain-lifecycle-"));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  return directory;
}

function readState(directory) {
  return JSON.parse(fs.readFileSync(marker(directory, stateFile), "utf8"));
}

function eventTypes(directory) {
  return readState(directory).events.map(event => event.type);
}

async function waitForMarker(directory, name) {
  const file = marker(directory, name);
  const deadline = performance.now() + 5000;
  while (!fs.existsSync(file) && performance.now() < deadline) await delay(20);
  assert.ok(fs.existsSync(file), `Missing child marker ${name}`);
}

function pipeChild(directory, behavior) {
  // A bounded fixture with no networking, hardware, keys or chain code.
  const watchdog = setTimeout(() => { process.exitCode = 91; process.stdin.destroy(); }, 8000);
  process.stdin.on("end", () => {
    fs.writeFileSync(marker(directory, "pipe-eof"), "EOF");
    if (behavior === "slow") {
      const drain = setInterval(() => {
        if (fs.existsSync(marker(directory,"release-child")) || process.exitCode === 91) {
          clearInterval(drain);
          clearTimeout(watchdog);
        }
      },10);
    } else {
      clearTimeout(watchdog);
      if (behavior === "close-error") process.exitCode = 23;
    }
  });
  process.stdin.on("data", bytes=>fs.appendFileSync(marker(directory,"control"),bytes));
  process.stdin.resume();
  fs.writeFileSync(marker(directory, "child-ready"), "ready");
  if (behavior === "unexpected") {
    clearTimeout(watchdog);
    process.stdin.destroy();
    process.exitCode = 23;
  }
}

function candidateFiles() {
  assert.equal(process.platform, "linux", "Use the dedicated Linux Cloud workspace");
  assert.ok(process.env.CANDIDATE, "Set CANDIDATE to the standalone Desktop source root");
  const candidate = path.resolve(process.env.CANDIDATE);
  const source = path.join(candidate, "app");
  const archive = process.env.APP_ASAR && path.resolve(process.env.APP_ASAR);
  const asar = archive && createRequire(path.join(candidate, "build/package.json"))("@electron/asar");
  const read = name => archive ? asar.extractFile(archive, name).toString() :
    fs.readFileSync(path.join(source, name), "utf8");
  const profile = JSON.parse(read("package.json"));
  assert.equal(profile.version, "1.0.8");
  if (archive) assert.match(profile.coreSha256, /^[0-9a-f]{64}$/);
  profile.coreSha256 = createHash("sha256").update(dummyBinary).digest("hex");
  return {source, read, profile, bundled: Boolean(archive)};
}

async function launch(directory, behavior = "normal") {
  const {source, read, profile, bundled} = candidateFiles();
  const binary = marker(directory, "rasterchain-core");
  fs.writeFileSync(binary, dummyBinary);
  const handlers = new Map();
  const children = [];
  const notifications = [];
  const closing = [], dialogs = [];
  let acknowledge;
  const acknowledged = new Promise(resolve=>{acknowledge=()=>resolve({response:0});});
  let sourceDiagnostics;
  if (!bundled) sourceDiagnostics = createRequire(path.join(source, "main.cjs"))("./diagnostics.cjs");
  let locks = 0;
  let quitRequests = 0;
  let exits = 0;
  let window;
  let completeQuit;
  let resolveWindow;
  const quit = new Promise(resolve => { completeQuit = resolve; });
  const windowLoaded = new Promise(resolve => { resolveWindow = resolve; });

  const web = Object.assign(new EventEmitter(), {
    mainFrame: {url: "rasterapp://desktop/index.html"},
    isDestroyed: () => false,
    setWindowOpenHandler() {},
    send(name,data) {
      notifications.push(name);
      if (name === "raster:closing") closing.push(structuredClone(data));
    }
  });
  const app = Object.assign(new EventEmitter(), {
    setName() {}, enableSandbox() {}, disableHardwareAcceleration() {},
    commandLine: {appendSwitch() {}},
    requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(),
    getPath: () => directory,
    quit() {
      quitRequests++;
      let prevented = false;
      app.emit("before-quit", {preventDefault() { prevented = true; },get defaultPrevented(){return prevented;}});
      if (!prevented) {
        exits++;
        app.emit("will-quit");
        completeQuit();
      }
    }
  });
  const powerMonitor = new EventEmitter();
  const electron = {protocol:{registerSchemesAsPrivileged(schemes){assert.equal(schemes[0].scheme,"rasterapp");}},
    app, powerMonitor,
    Menu: {setApplicationMenu() {}},
    ipcMain: {handle: (name, fn) => handlers.set(name, fn)},
    dialog: {
      showErrorBox() { assert.fail("Packaged launcher failed to open"); },
      showMessageBox(...args) {
        dialogs.push({options:args.at(-1),exitCode:children[0]?.child.exitCode});
        return acknowledged;
      }
    },
    session: {fromPartition:()=>({protocol:{handle(scheme){assert.equal(scheme,"rasterapp");}},
      webRequest: {onBeforeRequest() {}}, setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, on() {}
    })},
    BrowserWindow: class extends EventEmitter {
      constructor() { super(); window = this; }
      webContents = web;
      isDestroyed() { return false; }
      visible = true;
      minimized = false;
      isVisible() {return this.visible;}
      isMinimized() {return this.minimized;}
      restore() {this.minimized=false;this.visible=true;}
      show() {this.visible=true;}
      hide() {this.visible=false;}
      focus() {}
      close() {
        let prevented = false;
        this.emit("close",{preventDefault(){prevented=true;},get defaultPrevented(){return prevented;}});
        if (!prevented) {
          this.visible=false;
          this.emit("closed");
          app.emit("window-all-closed");
        }
        return prevented;
      }
      loadURL() { resolveWindow(); }
    }
  };
  const platform = Object.assign(new EventEmitter(), {
    platform: "linux", resourcesPath: directory, env: {}, version: process.version, versions: process.versions,
    nextTick: process.nextTick
  });
  const boundary = name => () => assert.fail(`Unexpected ${name} access`);
  const fakeRequire = name => {
    const moduleName = name.replace(/^node:/, "");
    const network = boundary("network");
    switch (moduleName) {
      case "electron": return electron;
      case "./package.json": return profile;
      case "./diagnostics.cjs":
        if (!bundled) return sourceDiagnostics;
        break;
      case "./vault.cjs":
        if (!bundled) return {createVault: () => ({lock: () => locks++, invoke: boundary("wallet action")})};
        break;
      case "./transfers.cjs":
        if (!bundled) return {createTransfers: () => ({})};
        break;
      case "./mining-history.cjs": return require(path.join(source,"mining-history.cjs"));
      case "./settings.cjs": return require(path.join(source,"settings.cjs"));
      case "./cli-updates.cjs": return require(path.join(source,"cli-updates.cjs"));
      case "./updates.cjs": return require(path.join(source,"updates.cjs"));
      case "./chain-view.cjs":
        if (!bundled) return {createChainView: boundary("chain RPC")};
        break;
      case "ethers":
        if (!bundled) return {SigningKey:createRequire(path.join(source,"main.cjs"))("ethers").SigningKey, getAddress: boundary("mining")};
        break;
      case "http":
      case "https": return {...require(name), request: network, get: network, createServer: network};
      case "http2": return {...require(name), connect: network, createServer: network, createSecureServer: network};
      case "net":
      case "tls": return {...require(name), connect: network, createConnection: network, createServer: network};
      case "dgram": return {...require(name), createSocket: network};
      case "dns":
      case "dns/promises": return new Proxy(require(name), {get: (target, key) =>
        key === "promises" ? fakeRequire("dns/promises") : typeof target[key] === "function" ? network : target[key]});
      case "process": return platform;
      case "child_process": return {
        execFile: boundary("hardware"),
        spawn(executable, args, options) {
          assert.equal(executable, binary);
          assert.equal(args[0], "node");
          assert.ok(args.includes("--parent-pipe"));
          assert.equal(options.shell, false);
          assert.deepEqual(options.stdio, ["pipe", "ignore", "pipe"]);
          const child = spawn(process.execPath, [__filename, "--pipe-child", directory, behavior], {
            shell: false, stdio: options.stdio, env: {}
          });
          children.push({child, closed: once(child, "close")});
          return child;
        }
      };
      default: if (isBuiltin(name)) return require(name);
    }
    throw Error(`Unexpected module ${name}`);
  };

  const timers = new Map();
  let now = 0;
  const setTimer = (action, ms) => {
    const handle = {unref(){return this;}};
    timers.set(handle, {action, due: now + ms});
    return handle;
  };
  const clearTimer = handle => timers.delete(handle);
  function advance(ms) {
    now += ms;
    for (const [handle, timer] of timers) {
      if (timer.due <= now) {
        timers.delete(handle);
        timer.action();
      }
    }
  }

  const module = {exports: {}};
  const entry = new Function("require", "__dirname", "__filename", "process", "module", "exports",
    "setTimeout", "clearTimeout", "fetch", read("main.cjs"));
  entry(fakeRequire, source, path.join(source, "main.cjs"), platform, module, module.exports,
    setTimer, clearTimer, boundary("network"));
  await windowLoaded;
  const sender = {sender: web, senderFrame: web.mainFrame};
  return {
    app, web, window, powerMonitor, children, notifications, closing, dialogs, acknowledge, advance, quit, bundled,
    get locks() { return locks; },
    get quitRequests() { return quitRequests; },
    get exits() { return exits; },
    invoke: (name, input) => handlers.get(`raster:${name}`)(sender, input)
  };
}

async function start(launcher, directory) {
  assert.equal(launcher.children.length, 0, "Launcher started a child before explicit IPC");
  assert.equal((await launcher.invoke("start", {mode: "node"})).state, "starting");
  await waitForMarker(directory, "child-ready");
  assert.equal(launcher.children.length, 1);
  return launcher.children[0];
}

async function runWorker(directory) {
  const launcher = await launch(directory);
  await start(launcher, directory);
  fs.writeFileSync(marker(directory, "launcher-ready"), "ready");
}

function assertProgress(launcher,title,slow=false) {
  const progress=launcher.closing.at(-1);
  assert.equal(progress?.title,title);
  assert.equal(progress.slow,slow);
  assert.ok(progress.rows.length>0);
  assert.ok(progress.rows.some(item=>item.state==="pending"));
  for (const item of progress.rows) {
    assert.ok(typeof item.label==="string" && item.label.length>0);
    assert.ok(["pending","done","error"].includes(item.state));
    assert.equal(typeof item.detail,"string");
  }
}

async function verifyDrain(launcher,directory,item,title) {
  await waitForMarker(directory,"pipe-eof");
  assert.deepEqual(fs.readFileSync(marker(directory,"control")),Buffer.from([1]));
  assertProgress(launcher,title);
  launcher.advance(120000);
  await delay(10);
  assertProgress(launcher,title,true);
  assert.equal(item.child.killed,false);
  assert.equal(item.child.exitCode,null);
  assert.equal(item.child.signalCode,null);
  assert.equal(launcher.window.isVisible(),true);
  assert.equal(readState(directory).dirty,true);
  assert.equal(eventTypes(directory).includes("client-forced-stop"),false);
  assert.equal(launcher.dialogs.length,0);
  assert.equal(launcher.exits,0);
}

if (process.argv[2] === "--pipe-child") {
  pipeChild(process.argv[3], process.argv[4]);
} else if (process.argv[2] === "--desktop-worker") {
  runWorker(process.argv[3]).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  test("normal quit closes the real control pipe, waits and records a clean shutdown", {timeout: 12000}, async t => {
    const directory = fixtureDirectory(t);
    const launcher = await launch(directory);
    assert.equal((await launcher.invoke("status")).diagnostics.recoveredFromUncleanExit, false);
    launcher.powerMonitor.emit("lock-screen");
    launcher.powerMonitor.emit("suspend");
    launcher.window.emit("minimize");
    assert.deepEqual(launcher.notifications, Array(3).fill("raster:locked"));
    const lock = launcher.web.listeners("did-start-loading")[0];
    assert.equal(typeof lock, "function");
    assert.ok(launcher.web.listeners("destroyed").includes(lock));
    launcher.web.emit("did-start-loading");
    launcher.web.emit("destroyed");
    if (!launcher.bundled) assert.equal(launcher.locks, 5);

    const child = await start(launcher, directory);
    launcher.app.quit();
    assert.equal(launcher.quitRequests, 1);
    assert.equal(readState(directory).dirty, true);
    await launcher.quit;
    assert.deepEqual(await child.closed, [0, null]);
    assert.ok(fs.existsSync(marker(directory, "pipe-eof")));
    assert.equal(launcher.quitRequests, 2);
    if (!launcher.bundled) assert.ok(launcher.locks > 5);
    assert.deepEqual(eventTypes(directory), ["desktop-start", "node-start", "node-stop", "desktop-stop"]);
    assert.equal(readState(directory).dirty, false);
    assert.deepEqual(fs.readFileSync(marker(directory,"control")),Buffer.from([1]));
  });

  test("renderer crash stops the child and leaves a recovery warning for the next startup", {timeout: 12000}, async t => {
    const directory = fixtureDirectory(t);
    const launcher = await launch(directory);
    const child = await start(launcher, directory);
    launcher.web.emit("render-process-gone");
    await launcher.quit;
    assert.deepEqual(await child.closed, [0, null]);
    assert.ok(fs.existsSync(marker(directory, "pipe-eof")));
    assert.ok(eventTypes(directory).includes("renderer-gone"));
    assert.equal(readState(directory).dirty, true);

    const reopened = await launch(directory);
    const status = await reopened.invoke("status");
    assert.equal(status.state, "stopped");
    assert.equal(status.diagnostics.recoveredFromUncleanExit, true);
    assert.equal(reopened.children.length, 0);
    reopened.app.quit();
    await reopened.quit;
  });

  test("slow quit stays visible, ignores repeated quits and never kills a draining client", {timeout: 12000}, async t => {
    const directory = fixtureDirectory(t);
    const launcher = await launch(directory, "slow");
    const child = await start(launcher, directory);
    launcher.window.hide();
    launcher.app.quit();
    await verifyDrain(launcher,directory,child,"Closing safely");
    launcher.app.quit();
    launcher.app.quit();
    assert.equal(launcher.quitRequests,3);
    assert.equal(launcher.exits,0);
    assert.equal(readState(directory).dirty,true);
    assert.equal(child.child.killed,false);
    fs.writeFileSync(marker(directory,"release-child"),"done");
    await launcher.quit;
    assert.deepEqual(await child.closed,[0,null]);
    assert.equal(launcher.quitRequests,4);
    assert.equal(launcher.exits,1);
    assert.deepEqual(eventTypes(directory),["desktop-start","node-start","node-stop","desktop-stop"]);
    assert.equal(readState(directory).dirty,false);
    assert.equal(launcher.children.length, 1);
  });

  test("ordinary window close waits for the client with the progress window visible",{timeout:12000},async t=>{
    const directory=fixtureDirectory(t);
    const launcher=await launch(directory,"slow");
    const child=await start(launcher,directory);
    assert.equal(launcher.window.close(),true);
    await verifyDrain(launcher,directory,child,"Closing safely");
    const before=launcher.quitRequests;
    fs.writeFileSync(marker(directory,"release-child"),"done");
    await launcher.quit;
    assert.deepEqual(await child.closed,[0,null]);
    assert.equal(launcher.quitRequests,before+1);
    assert.equal(readState(directory).dirty,false);
  });

  test("a failed child close waits for acknowledgment before exiting",{timeout:12000},async t=>{
    const directory=fixtureDirectory(t);
    const launcher=await launch(directory,"close-error");
    const child=await start(launcher,directory);
    launcher.app.quit();
    assert.deepEqual(await child.closed,[23,null]);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(launcher.dialogs.length,1);
    assert.equal(launcher.dialogs[0].exitCode,23);
    assert.equal(launcher.quitRequests,1);
    assert.equal(launcher.exits,0);
    assert.ok(launcher.closing.some(p=>p.error || p.rows.some(r=>r.state==="error")));
    assert.ok(eventTypes(directory).includes("node-error"));
    assert.equal(eventTypes(directory).includes("node-stop"),false);
    launcher.acknowledge();
    await launcher.quit;
    assert.equal(launcher.quitRequests,2);
    assert.equal(launcher.exits,1);
  });

  test("an unsuccessful Stop reports an error only after exit, keeping Desktop open",{timeout:12000},async t=>{
    const directory=fixtureDirectory(t);
    const launcher=await launch(directory,"close-error");
    const child=await start(launcher,directory);
    child.child.stderr.emit("data","2027/01/01 18:10:10 Local RPC ready\n");
    const status=await launcher.invoke("stop");
    assert.equal(child.child.exitCode,23);
    assert.equal(status.state,"error");
    assert.ok(status.error);
    assert.doesNotMatch(status.error,/RPC ready|2027|SIGKILL/);
    assert.ok(eventTypes(directory).includes("node-error"));
    assert.equal(launcher.dialogs.length,0);
    assert.equal(launcher.quitRequests,0);
    launcher.app.quit();
    await launcher.quit;
  });

  test("unexpected child exit records failure and never starts a replacement", {timeout: 12000}, async t => {
    const directory = fixtureDirectory(t);
    const launcher = await launch(directory, "unexpected");
    const child = await start(launcher, directory);
    assert.deepEqual(await child.closed, [23, null]);
    launcher.advance(300000);
    const status = await launcher.invoke("status");
    assert.equal(status.state, "error");
    assert.equal(status.error,"The local client stopped unexpectedly. Check Logs before restarting.");
    assert.ok(eventTypes(directory).includes("node-error"));
    assert.equal(launcher.children.length, 1);
    launcher.app.quit();
    await launcher.quit;
  });

  test("parent loss delivers kernel pipe EOF to the inert child and leaves a dirty marker", {timeout: 14000}, async t => {
    const directory = fixtureDirectory(t);
    const worker = spawn(process.execPath, [__filename, "--desktop-worker", directory], {
      shell: false, stdio: ["ignore", "ignore", "inherit"],
      env: {CANDIDATE: process.env.CANDIDATE, APP_ASAR: process.env.APP_ASAR}
    });
    const closed = once(worker, "close");
    try {
      await waitForMarker(directory, "launcher-ready");
      assert.equal(readState(directory).dirty, true);
      assert.equal(fs.existsSync(marker(directory, "pipe-eof")), false);
      assert.equal(worker.kill("SIGKILL"), true);
      assert.deepEqual(await closed, [null, "SIGKILL"]);
      await waitForMarker(directory, "pipe-eof");
      assert.equal(readState(directory).dirty, true);
      assert.equal(eventTypes(directory).includes("desktop-stop"), false);
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
      await closed;
    }
  });
}
if (!process.argv.includes("--pipe-child") && !process.argv.includes("--desktop-worker")) {
  test("quit during an existing Stop joins one drain and never reopens the UI",{timeout:12000},async t=>{
    const directory=fixtureDirectory(t);
    const launcher=await launch(directory,"slow");
    const item=await start(launcher,directory);
    const stopped=launcher.invoke("stop");
    await waitForMarker(directory,"pipe-eof");
    launcher.app.quit();
    launcher.app.quit();
    await verifyDrain(launcher,directory,item,"Closing safely");
    fs.writeFileSync(marker(directory,"release-child"),"done");
    await Promise.all([stopped,launcher.quit]);
    assert.deepEqual(await item.closed,[0,null]);
    assert.equal(launcher.exits,1);
    assert.equal(launcher.closing.some(frame=>frame.finished),false);
    assert.equal(launcher.children.length,1);
  });

  test("slow Stop stays pending until clean exit and keeps the app open",{timeout:12000},async t=>{
    const directory=fixtureDirectory(t);
    const launcher=await launch(directory,"slow");
    const item=await start(launcher,directory);
    item.child.stderr.emit("data","2027/01/01 18:10:10 Local RPC ready\n");
    let resolved=false;
    const stopped=launcher.invoke("stop").then(status=>{resolved=true;return status;});
    await verifyDrain(launcher,directory,item,"Stopping safely");
    assert.equal(resolved,false);
    assert.equal(launcher.quitRequests,0);
    fs.writeFileSync(marker(directory,"release-child"),"done");
    const status=await stopped;
    assert.deepEqual(await item.closed,[0,null]);
    assert.equal(status.state,"stopped");
    assert.equal(status.error,null);
    assert.equal(launcher.quitRequests,0);
    assert.ok(status.logs.some(line=>line.includes("Local RPC ready")));
    launcher.app.quit();
    await launcher.quit;
  });
}
