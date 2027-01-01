"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createMiningHistory} = require("../app/mining-history.cjs");

const beneficiary = "0x" + "12".repeat(20);
const options = {beneficiary,pool:true,cutoff:84,gpus:["GPU-private-1","GPU-private-2"],
  logs:"untrusted log text",privateKey:"synthetic-secret"};

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"desktop-history-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir = path.join(root,"profile");
  const file = path.join(dir,"mining-history-v1.json");
  const open = ()=>createMiningHistory(dir);
  return {root,dir,file,open};
}

test("history is lazy, local and restricted to public session fields",t=>{
  const {dir,file,open} = fixture(t);
  const history = open();
  assert.deepEqual(history.snapshot(),{available:true,sessions:[]});
  assert.equal(fs.existsSync(dir),false);
  assert.equal(history.start(options),true);
  const row = history.snapshot().sessions[0];
  assert.equal(new Date(row.startedAt).toISOString(),row.startedAt);
  assert.deepEqual(row,{startedAt:row.startedAt,endedAt:null,mode:"RasterPool",
    address:beneficiary,devices:2,cutoff:84,outcome:"active"});
  row.outcome = "error";
  assert.equal(history.snapshot().sessions[0].outcome,"active");
  assert.equal(history.start(options),false);
  assert.equal(history.finish("stopped"),true);
  assert.equal(history.finish("error"),false);
  const data = fs.readFileSync(file,"utf8");
  assert.doesNotMatch(data,/GPU-private|secret|privateKey|logs|untrusted/);
  const disk = JSON.parse(data);
  assert.deepEqual(disk.sessions,history.snapshot().sessions);
  assert.equal(disk.sessions[0].outcome,"stopped");
  assert.equal(new Date(disk.sessions[0].endedAt).toISOString(),disk.sessions[0].endedAt);
  disk.sessions[0].raw = "extra log text";
  fs.writeFileSync(file,JSON.stringify(disk));
  assert.deepEqual(open().snapshot(),history.snapshot());
  assert.ok(fs.readFileSync(file,"utf8").includes("extra log text"),"clean startup must not rewrite history");
});

test("a crash records an unknown end once and clearing preserves only the current session",t=>{
  const {file,open} = fixture(t);
  const first = open();
  first.start(options);
  const next = open();
  const interrupted = next.snapshot().sessions[0];
  assert.equal(interrupted.outcome,"interrupted");
  assert.equal(interrupted.endedAt,null);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,"utf8")).sessions,[interrupted]);
  assert.equal(next.start({...options,pool:false,gpus:["GPU-private-1"]}),true);
  const active = next.snapshot().sessions[0];
  assert.equal(active.mode,"Solo");
  assert.equal(next.clear(),true);
  assert.deepEqual(next.snapshot().sessions,[active]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,"utf8")).sessions,[active]);
  assert.equal(next.finish("forced"),true);
  assert.equal(open().snapshot().sessions[0].outcome,"forced");
  assert.equal(next.clear(),true);
  assert.deepEqual(open().snapshot(),{available:true,sessions:[]});
});

test("only the newest 50 sessions survive a restart",t=>{
  const {open} = fixture(t);
  const history = open();
  for (let i=0;i<52;i++) {
    assert.equal(history.start({...options,cutoff:i+2}),true);
    assert.equal(history.finish("error"),true);
  }
  const {available,sessions} = open().snapshot();
  assert.equal(available,true);
  assert.deepEqual(sessions.map(row=>row.cutoff),Array.from({length:50},(_,i)=>53-i));
  assert.ok(sessions.every(row=>row.outcome==="error"));
});

test("invalid inputs cannot create history or change an active session",t=>{
  const {open,file} = fixture(t);
  const history = open();
  for (const fields of [{pool:1},{cutoff:85},{cutoff:1},{gpus:[]},{gpus:Array(65)},
    {beneficiary:"0x"+"0".repeat(40)},{beneficiary:"0x"+"a".repeat(64)}]) {
    assert.equal(history.start({...options,...fields}),false);
  }
  assert.equal(fs.existsSync(file),false);
  history.start(options);
  assert.equal(history.finish("arbitrary text"),false);
  assert.equal(history.snapshot().sessions[0].outcome,"active");
});

test("damaged or oversized history stays untouched until explicit clear",t=>{
  const {dir,file,open} = fixture(t);
  fs.mkdirSync(dir);
  for (const bytes of ["{","x".repeat(16385),JSON.stringify({sessions:[{outcome:"bad"}]})]) {
    fs.writeFileSync(file,bytes);
    const history = open();
    assert.deepEqual(history.snapshot(),{available:false,sessions:[]});
    assert.equal(history.start(options),false);
    assert.equal(fs.readFileSync(file,"utf8"),bytes);
    assert.equal(history.clear(),true);
    assert.equal(history.finish("stopped"),true);
    assert.equal(open().snapshot().sessions.length,1);
  }
});

test("unwritable storage does not interrupt session tracking",t=>{
  const {dir,open} = fixture(t);
  fs.writeFileSync(dir,"unrelated");
  const history = open();
  assert.equal(history.start(options),false);
  assert.equal(history.finish("error"),false);
  assert.equal(history.snapshot().available,false);
  assert.equal(history.snapshot().sessions[0].outcome,"error");
  assert.equal(fs.readFileSync(dir,"utf8"),"unrelated");
});
