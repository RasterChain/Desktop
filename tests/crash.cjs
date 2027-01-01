"use strict";

// Linux Cloud only. Point CANDIDATE at an unpacked source candidate with its
// app dependencies installed. This file is never part of a Desktop package.
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs/promises");
const {readFileSync, writeSync} = require("node:fs");
const {spawnSync} = require("node:child_process");
const {createRequire} = require("node:module");
const {randomBytes} = require("node:crypto");
const assert = require("node:assert/strict");
const root = process.env.CANDIDATE;
assert.ok(root && path.isAbsolute(root), "Supply an absolute CANDIDATE directory");
const {Wallet,Transaction} = createRequire(path.join(root,"app/package.json"))("ethers");
const {createVault} = require(path.join(root,"app/vault.cjs"));
const {createTransfers} = require(path.join(root,"app/transfers.cjs"));

const genesis = "0xa985b5600739efbcbf66ae28f0d80a99be407e1610acc463a15b3b3a9af2d5fb";
const head = "0x" + "14".repeat(32);
const payment = {to:"0x"+"42".repeat(20),amount:"0.01"};
function open(dir,onPost) {
  const transfers = createTransfers(async (method,args)=>{
    switch (method) {
      case "eth_chainId": return "0xb2d4";
      case "eth_getBlockByNumber": return args[0] === "0x0"
        ? {number:"0x0",hash:genesis} : {number:"0x12",hash:head,transactions:[]};
      case "eth_getCode": return "0x";
      case "eth_getBalance": return "0xde0b6b3a7640000";
      case "eth_getTransactionCount": return "0x0";
      case "eth_gasPrice": return "0x7";
      case "eth_getTransactionReceipt": return null;
      case "eth_sendRawTransaction": return onPost(Transaction.from(args[0]).hash);
      default: throw Error("Unexpected offline method");
    }
  });
  return createVault(dir,transfers,async()=>true);
}

// Intercept only the disposable child's filesystem calls. A synchronous
// marker proves the requested boundary was reached before the OS killed it.
async function child() {
  const {dir,stage,password,secret} = JSON.parse(readFileSync(0,"utf8"));
  function hit(point) {
    if (stage !== point) return;
    writeSync(1,point+"\n");
    if (point.startsWith("full-")) throw Object.assign(Error("disk full"),{code:"ENOSPC"});
    process.kill(process.pid,"SIGKILL");
  }
  const wallet = open(dir,hash=>{
    writeSync(1,"mock-post "+hash+"\n");
    hit("after-post");
    return hash;
  });
  const {link,rename,open:openFile} = fs;
  fs.link = async (source,dest)=>{
    if (dest !== path.join(dir,"wallet-v1.json")) return link(source,dest);
    hit("before-link");
    await link(source,dest);
    hit("after-link");
  };
  if (stage.endsWith("-link")) {
    await wallet.invoke("restore",{secret,password});
    throw Error("Missed link boundary");
  }
  await wallet.invoke("restore",{secret,password});
  const {id} = await wallet.invoke("review",payment);
  fs.rename = async (source,dest)=>{
    if (dest !== path.join(dir,"accounts-v1.json")) return rename(source,dest);
    hit("before-rename");
    hit("full-rename");
    await rename(source,dest);
    hit("after-rename");
  };
  fs.open = async (file,...args)=>{
    const handle = await openFile(file,...args);
    if (file === dir && stage === "full-directory-sync") {
      handle.sync = async ()=>hit(stage);
    } else if (file.startsWith(path.join(dir,"accounts-v1.json.")) && file.endsWith(".tmp")) {
      if (stage === "full-write") {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async data=>{
          await write(data.slice(0,15));
          hit(stage);
        };
      }
      if (stage === "full-sync") handle.sync = async ()=>hit(stage);
    }
    return handle;
  };
  await assert.rejects(wallet.invoke("send",{id,password}),/Nothing was submitted/);
  assert.equal((await wallet.invoke("state")).pending,null);
  writeSync(1,"blocked\n");
}

if (process.argv[2] === "worker") {
  child().catch(()=>{ process.exitCode = 1; });
} else {
  const {test} = require("node:test");
  for (const stage of ["before-link","after-link","before-rename","after-rename","after-post",
                       "full-write","full-sync","full-rename","full-directory-sync"]) {
    test("wallet restart / "+stage,async t=>{
      assert.equal(process.platform,"linux");
      const dir = await fs.mkdtemp(path.join(os.tmpdir(),"desktop-crash-"));
      t.after(()=>fs.rm(dir,{recursive:true,force:true}));
      const key = Wallet.createRandom();
      const password = randomBytes(24).toString("hex");
      // Disposable credentials travel only in the worker's stdin pipe.
      const run = spawnSync(process.execPath,[__filename,"worker"],{
        input:JSON.stringify({stage,dir,password,secret:key.privateKey}),
        encoding:"utf8",timeout:45000,killSignal:"SIGKILL",
        env:{CANDIDATE:root}
      });
      assert.ifError(run.error);
      const lines = run.stdout.trim().split("\n");
      let posted;
      if (stage === "after-post") {
        const marker = lines.shift();
        assert.match(marker,/^mock-post 0x[0-9a-f]{64}$/);
        posted = marker.slice("mock-post ".length);
      }
      if (stage.startsWith("full-")) {
        assert.equal(run.status,0);
        assert.deepEqual(lines,[stage,"blocked"]);
        assert.ok(!(await fs.readdir(dir)).some(name=>name.endsWith(".tmp")));
      } else {
        assert.equal(run.signal,"SIGKILL");
        assert.deepEqual(lines,[stage]);
      }
      const posts = [];
      const restart = open(dir,hash=>{ posts.push(hash); return hash; });
      if (stage === "before-link") {
        assert.equal((await restart.invoke("state")).exists,false);
        await assert.rejects(restart.invoke("generate"),/Choose Restore/);
        await restart.invoke("restore",{secret:key.privateKey,password});
        restart.lock();
      }
      const state = await restart.invoke("unlock",{password});
      assert.equal(state.accounts[0],key.address);
      if (["after-rename","after-post","full-directory-sync"].includes(stage)) {
        // A rename can succeed even if the subsequent directory flush fails.
        // The visible hash must still guard against an accidental new send.
        assert.match(state.pending,/^0x[0-9a-f]{64}$/);
        assert.equal(state.canRetry,true);
        if (posted) assert.equal(state.pending,posted);
        await assert.rejects(restart.invoke("review",payment),/still pending/);
        assert.equal(posts.length,0);
        const retry = await restart.invoke("retry",{hash:state.pending,password});
        assert.equal(retry.hash,state.pending);
        assert.deepEqual(posts,[state.pending]);
      } else {
        assert.equal(state.pending,null);
        assert.equal((await restart.invoke("review",payment)).nonce,"0");
        assert.equal(posts.length,0);
      }
      restart.lock();
    });
  }
}
