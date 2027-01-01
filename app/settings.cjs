"use strict";
const path = require("node:path");
const fs = require("node:fs");
const {createStartup} = require("./startup.cjs");

function createSettings({app,win,Menu,Tray,kind,lock,timeout,quitting,confirming,platform,env,exe,icon}) {
  const file = path.join(app.getPath("userData"),"desktop-settings.json");
  const startup=createStartup({app,kind,platform,executable:exe,
    configDir:platform==="linux" ? app.getPath("appData") : ""});
  const times=[1,2,5,10,15];
  let preferences={tray:false,lockMinimize:true,lockBlur:false,timeout:5};
  let tray=null, exiting=false;
  let trayAvailable=typeof Tray==="function" && (platform==="win32" ||
    (platform==="linux" && Boolean(env.DBUS_SESSION_BUS_ADDRESS && env.XDG_CURRENT_DESKTOP)));
  try {
    const saved=JSON.parse(fs.readFileSync(file,"utf8"));
    for (const key of ["tray","lockMinimize","lockBlur"]) {
      if (typeof saved[key]==="boolean") preferences[key]=saved[key];
    }
    if (times.includes(saved.timeout)) preferences.timeout=saved.timeout;
  } catch {}
  function status(){
    let startupAvailable=startup.supported,enabled=false;
    try { if(startupAvailable) enabled=startup.enabled(); } catch { startupAvailable=false; }
    return {...preferences,tray:Boolean(tray),trayAvailable,startupAvailable,startup:enabled};
  }
  function restore(){
    if (exiting || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  function disableTray(){
    tray?.destroy();
    tray=null;
  }
  function enableTray(){
    if (tray) return;
    if (!trayAvailable) throw Error("The system tray is unavailable in this session.");
    try {
      tray=new Tray(icon);
      tray.setToolTip("RasterChain Desktop");
      tray.setContextMenu(Menu.buildFromTemplate([
        {label:"Open RasterChain", click:restore},
        {label:"Lock wallet", click:lock},
        {type:"separator"},
        {label:"Quit and stop client", click:()=>app.quit()}
      ]));
      tray.on("click",restore);
      tray.on("double-click",restore);
    } catch {
      disableTray();
      trayAvailable=false;
      throw Error("Could not create the system tray icon. Desktop will stay visible.");
    }
  }
  function action(name,value) {
    if (name==="status") return status();
    if (name==="lock") { lock(); return status(); }
    if (name==="startup" && typeof value==="boolean" && startup.supported) {
      startup.set(value);
      return status();
    }
    if (name==="timeout" ? !times.includes(value) :
        !["lockMinimize","lockBlur","tray"].includes(name) || typeof value!=="boolean") throw Error("Invalid preference.");
    const next={...preferences,[name]:value};
    if (name==="tray" && value) enableTray();
    const tmp=file+"."+require("node:crypto").randomUUID()+".tmp";
    try {
      fs.writeFileSync(tmp,JSON.stringify(next),{mode:0o600,flag:"wx",flush:true});
      fs.renameSync(tmp,file);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      if (!preferences.tray) disableTray();
      throw Error("Could not save Desktop preferences.");
    }
    preferences=next;
    if (!preferences.tray) disableTray();
    if (name==="timeout") timeout(value);
    return status();
  }
  if (preferences.tray) { try { enableTray(); } catch {} }
  timeout(preferences.timeout);
  win.on("minimize",()=>{
    if (tray || preferences.lockMinimize) lock();
    if (tray && !quitting()) win.hide();
  });
  win.on("close",event=>{
    if (!tray || exiting || quitting()) return;
    event.preventDefault();
    lock();
    win.hide();
  });
  win.on("blur",()=>{if(preferences.lockBlur && !confirming()) lock();});
  app.on("before-quit",()=>{exiting=true;});
  app.on("will-quit",disableTray);
  return {action,ready(background){
    if (!background || !tray || !status().startup) win.show();
  }};
}
module.exports={createSettings};
