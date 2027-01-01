"use strict";
const {test}=require("node:test");
const {EventEmitter}=require("node:events");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {createSettings}=require("../app/settings.cjs");

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"rc-settings-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const state={locks:0,hidden:0,shown:0,quit:0,timeout:0};
  let login=false;
  const app=Object.assign(new EventEmitter(),{getPath:()=>dir,
    getLoginItemSettings:()=>({openAtLogin:login}),setLoginItemSettings:v=>{login=v.openAtLogin;},
    quit(){state.quit++;app.emit("before-quit");app.emit("will-quit");}});
  const win=Object.assign(new EventEmitter(),{hide(){state.hidden++;},show(){state.shown++;},
    isMinimized:()=>false,isDestroyed:()=>false,focus(){}});
  class Tray extends EventEmitter {
    constructor(){super();state.icon=this;}
    setToolTip(){} setContextMenu(items){state.menu=items;}
    destroy(){state.icon=null;}
  }
  const start=()=>createSettings({app,win,kind:"windows",platform:"win32",exe:"C:\\Programs\\RasterChain.exe",
    Menu:{buildFromTemplate:x=>x},env:{},Tray,lock:()=>state.locks++,timeout:v=>state.timeout=v,
    quitting:()=>false,confirming:()=>state.confirming});
  return {app,win,state,start};
}
test("tray opt-in locks on hide, restores, quits and never prevents a real quit",t=>{
  const {app,win,state,start}=fixture(t);
  const {action}=start();
  assert.deepEqual(action("status"),{startupAvailable:true,trayAvailable:true,tray:false,startup:false,timeout:5,lockBlur:false,lockMinimize:true});
  action("lockMinimize",false);
  win.emit("minimize"); assert.equal(state.locks,0);
  action("tray",true);win.emit("minimize");
  assert.equal(state.locks,1);
  let prevented=0;
  win.emit("close",{preventDefault(){prevented++;}});
  assert.equal(prevented,1);assert.equal(state.hidden,2);assert.equal(state.locks,2);
  state.icon.emit("click");assert.equal(state.shown,1);
  state.menu[1].click();assert.equal(state.locks,3);
  state.menu.at(-1).click();assert.equal(state.quit,1);assert.equal(state.icon,null);
  win.emit("close",{preventDefault(){prevented++;}});
  assert.equal(prevented,1);
});
test("preference persistence, hidden sign-in and focus lock with native modal exception",t=>{
  const {app,win,state,start}=fixture(t);
  const {action,ready}=start();
  ready(true);assert.equal(state.shown,1);
  action("tray",true);action("startup",true);
  action("timeout",2);assert.equal(state.timeout,2);
  assert.throws(()=>action("timeout",0));
  action("lockBlur",true);win.emit("blur");assert.equal(state.locks,1);
  state.confirming=true;win.emit("blur");assert.equal(state.locks,1);
  app.emit("will-quit");
  const next=start();next.ready(true);assert.equal(state.shown,1);
  assert.equal(next.action("status").timeout,2);
  assert.equal(next.action("status").tray,true);
  next.action("tray",false);assert.equal(state.icon,null);
  next.action("lock");assert.equal(state.locks,2);
});
