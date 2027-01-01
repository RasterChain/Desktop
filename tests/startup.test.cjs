"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createStartup} = require("../app/startup.cjs");

const exe = "C:\\Users\\Example User\\AppData\\Local\\Programs\\RasterChain\\RasterChain.exe";
const linux = {platform:"linux",kind:"linux",executable:"/opt/rasterchain-desktop/RasterChain"};

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"raster-startup-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const configDir = path.join(root,"custom config");
  const directory = path.join(configDir,"autostart");
  const file = path.join(directory,"rasterchain-desktop.desktop");
  const open = () => createStartup({...linux,configDir});
  return {root,configDir,directory,file,open};
}

test("Windows login uses the installed executable and only the background argument",()=>{
  const changes = [];
  const args = {path:exe,args:["--background"]};
  let enabled = false;
  const app = {
    getLoginItemSettings(query) {
      assert.deepEqual(query,args);
      return {openAtLogin:enabled};
    },
    setLoginItemSettings(value) {
      changes.push(value);
      enabled = value.openAtLogin;
    }
  };
  const open = () => createStartup({app,platform:"win32",kind:"windows",executable:exe});
  const startup = open();
  assert.equal(startup.supported,true);
  assert.equal(startup.enabled(),false);
  assert.throws(()=>startup.set("true"));
  assert.deepEqual(changes,[]);
  startup.set(true);
  assert.equal(open().enabled(),true);
  assert.deepEqual(changes,[{...args,openAtLogin:true}]);
  open().set(false);
  assert.equal(startup.enabled(),false);
  assert.deepEqual(changes[1],{...args,openAtLogin:false});
  app.setLoginItemSettings = ()=>{};
  assert.throws(()=>startup.set(true),/Windows/);
  assert.equal(startup.enabled(),false);
});

test("Linux XDG startup is opt-in, idempotent and reversible",t=>{
  const {configDir,directory,file,open} = fixture(t);
  const startup = open();
  assert.equal(startup.supported,true);
  assert.equal(startup.enabled(),false);
  startup.set(false);
  assert.throws(()=>startup.set(1));
  assert.equal(fs.existsSync(configDir),false);
  startup.set(true);
  assert.equal(open().enabled(),true);
  const text = fs.readFileSync(file,"utf8");
  assert.deepEqual(text.split("\n").filter(line=>line.startsWith("Exec=")),["Exec="+linux.executable+" --background"]);
  assert.ok(text.includes("TryExec="+linux.executable+"\n"));
  assert.doesNotMatch(text,/mine|wallet|password/i);
  open().set(true);
  assert.deepEqual(fs.readdirSync(directory),[path.basename(file)]);
  open().set(false);
  assert.equal(startup.enabled(),false);
  assert.deepEqual(fs.readdirSync(directory),[]);
});

test("Linux preserves unrelated or customized startup entries and symlinks",t=>{
  const {root,directory,file,open} = fixture(t);
  fs.mkdirSync(directory,{recursive:true});
  const other = "[Desktop Entry]\nName=Other\nExec=/bin/false\n";
  fs.writeFileSync(file,other);
  const startup = open();
  for (const value of [false,true]) {
    assert.equal(startup.enabled(),false);
    assert.throws(()=>startup.set(value),/unchanged/);
    assert.equal(fs.readFileSync(file,"utf8"),other);
  }
  fs.unlinkSync(file);
  startup.set(true);
  const target = path.join(root,"existing.desktop");
  fs.renameSync(file,target);
  fs.symlinkSync(target,file);
  assert.equal(startup.enabled(),false);
  assert.throws(()=>startup.set(false),/unchanged/);
  assert.throws(()=>startup.set(true),/unchanged/);
  assert.equal(fs.readlinkSync(file),target);
});

test("portable and unsupported packages cannot register startup",t=>{
  const {configDir} = fixture(t);
  let calls = 0;
  const app = {getLoginItemSettings(){calls++;},setLoginItemSettings(){calls++;}};
  for (const input of [
    {...linux,kind:"portable"},
    {...linux,executable:"/tmp/RasterChain"},
    {...linux,configDir:"relative"},
    {...linux,platform:"darwin"},
    {platform:"win32",kind:"portable",executable:exe},
    {platform:"win32",kind:"windows",executable:"RasterChain.exe"}
  ]) {
    const startup = createStartup({configDir,app,...input});
    assert.equal(startup.supported,false);
    assert.equal(startup.enabled(),false);
    assert.throws(()=>startup.set(true),/installed/);
    assert.throws(()=>startup.set(false),/installed/);
  }
  assert.equal(calls,0);
  assert.equal(fs.existsSync(configDir),false);
});
