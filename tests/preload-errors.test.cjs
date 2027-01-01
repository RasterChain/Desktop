"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const vm = require("node:vm");
const source = readFileSync(require.resolve("../app/preload.cjs"),"utf8");

function bridge(invoke) {
  const events = {};
  const ipcRenderer = {invoke,on(name,fn) { events[name]=fn; }};
  let api;
  const contextBridge = {exposeInMainWorld(name,value) {
    assert.equal(name,"raster");
    api=value;
  }};
  vm.runInNewContext(source,{
    require(name) {
      assert.equal(name,"electron");
      return {contextBridge,ipcRenderer};
    },
    performance:{now:()=>1000},
    window:{addEventListener(name,fn){ events[name]=fn; }}
  });
  assert.ok(Object.isFrozen(api));
  return {api,events};
}

const remote = (channel,message)=>"Error invoking remote method 'raster:"+channel+"': Error: "+message;

async function fails(promise,expected) {
  await assert.rejects(promise,error=>{
    assert.equal(error.name,"Error");
    assert.equal(error.message,expected);
    assert.equal(error.stack,"Error: "+expected);
    assert.equal(error.cause,undefined);
    assert.equal(error.code,undefined);
    return true;
  });
}

test("preload keeps channel names, message shapes, replies and lock callback",async()=>{
  const calls=[];
  const {api,events}=bridge(async (...args)=>{ calls.push(args); return 42; });
  assert.equal(await api.wallet("state"),42);
  await api.wallet("select",{index:1});
  await api.settings("timeout",5);
  await api.updates("check");
  await api.lookup("123");
  await api.status();
  await api.start({mode:"node"});
  await api.stop();
  await api.devices();
  await api.openExplorer();
  events.pointerdown({isTrusted:false});
  events.pointerdown({isTrusted:true});
  events.pointerdown({isTrusted:true});
  let locks=0;
  api.onLock((...args)=>{ assert.equal(args.length,0); locks++; });
  events["raster:locked"]({sender:"not forwarded"});
  assert.equal(locks,1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),[
    ["raster:wallet",{action:"state",input:{}}],
    ["raster:wallet",{action:"select",input:{index:1}}],
    ["raster:settings",{action:"timeout",value:5}],
    ["raster:updates","check"],["raster:lookup","123"],["raster:status"],
    ["raster:start",{mode:"node"}],["raster:stop"],["raster:devices"],
    ["raster:explorer"],["raster:activity"]
  ]);
});

test("only known application errors cross the matching channel",async()=>{
  const cases=[
    ["wallet","unlock","Incorrect password or damaged wallet file."],
    ["wallet","unlock","Cannot read account history. Preserve both wallet files. Restore the matching backup in a clean profile and check past transfers before sending."],
    ["wallet","create","The requested words did not match. Check your backup and try again."],
    ["wallet","restore","Check the English recovery phrase or private key."],
    ["wallet","review","Insufficient XRC for the amount and maximum fee."],
    ["wallet","receipt","Missing saved payment for nonce 123. Check account history and restore the original payment record or wait for inclusion. Do not resend a different payment."],
    ["wallet","retry","This nonce was already used. Check the receipt and account history."],
    ["wallet","send","Could not save the transaction hash. Nothing was submitted."],
    ["wallet","send","Submission uncertain. Check the transaction hash before retrying."],
    ["start",{},"Use a RasterChain enode with a numeric IP and port."],
    ["start",{},"Select one or more GPUs."],
    ["devices",undefined,"NVIDIA inventory failed (exit 9). Check the driver and retry."],
    ["devices",undefined,"nvidia-smi was not found. Check the NVIDIA driver installation."],
    ["lookup","9","Block unavailable on this node. Check the local height."],
    ["lookup","x","Enter a block height, block hash, transaction hash or 0x address."],
    ["settings","startup","Windows did not apply the change. Check Startup apps in Windows Settings."],
    ["updates","enable","Wait for the current check to finish."]
  ];
  for(const [name,input,message] of cases) {
    const {api}=bridge(async()=>{ throw new Error(remote(name,message)); });
    await fails(api[name](input),message);
  }
  const {api}=bridge(()=>{ throw new Error("Transfer canceled."); });
  await fails(api.wallet("send"),"Transfer canceled.");
});

test("opaque errors, payloads, paths, stack traces and altered application messages stay private",async()=>{
  const marker="synthetic-sensitive-marker";
  const incorrect="Incorrect password or damaged wallet file.";
  const errors=[
    new Error("ENOENT: open C:\\Users\\"+marker+"\\wallet-v1.json"),
    new Error("EACCES: permission denied, open /home/"+marker+"/accounts-v1.json"),
    new Error(remote("wallet",JSON.stringify({method:"eth_sendRawTransaction",params:[marker]}))),
    new Error(remote("wallet",incorrect+"\n    at "+marker+":1:2")),
    new Error(remote("wallet",incorrect+" "+marker)),
    new Error(remote("wallet","Missing saved payment for nonce "+marker+". Check account history and restore the original payment record or wait for inclusion. Do not resend a different payment.")),
    new Error(remote("wallet","Missing saved payment for nonce 9007199254740992. Check account history and restore the original payment record or wait for inclusion. Do not resend a different payment.")),
    new Error(remote("lookup",incorrect)),
    new Error(remote("wallet","Check the address and its capitalization.")),
    {message:"x".repeat(1024),code:marker},
    {get message(){throw new Error(marker);}},
    marker,null,undefined
  ];
  for (const reason of errors) {
    const {api}=bridge(()=>Promise.reject(reason));
    await fails(api.wallet("unlock"),"Wallet operation failed. Check the wallet and network status.");
    for (const action of ["send","retry"]) {
      await fails(api.wallet(action),"Submission uncertain. Check the transaction hash before retrying.");
    }
  }
});

test("launcher, settings, update and explorer failures use channel-specific guidance",async()=>{
  const {api}=bridge(()=>{ throw Object.assign(new Error("synthetic system detail"),{code:"EIO"}); });
  await fails(api.status(),"Could not refresh the client status.");
  await fails(api.start({mode:"node"}),"Could not start the client. Check Node and Logs.");
  await fails(api.stop(),"Could not confirm shutdown. Check Node and Logs before restarting.");
  await fails(api.devices(),"NVIDIA inventory failed. Check the driver and retry.");
  await fails(api.lookup("x"),"Local node request failed. Check Node and try again.");
  await fails(api.openExplorer(),"Could not open the explorer.");
  await fails(api.settings("startup",true),"Could not apply Desktop settings.");
  await fails(api.updates("check"),"Could not complete the update request.");
});
