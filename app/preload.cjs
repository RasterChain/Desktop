"use strict";

const {contextBridge, ipcRenderer} = require("electron");

contextBridge.exposeInMainWorld("raster", Object.freeze({
  wallet: (action, input = {}) => ipcRenderer.invoke("raster:wallet", {action, input}),
  onLock: callback => { ipcRenderer.on("raster:locked", () => callback()); },
  status: () => ipcRenderer.invoke("raster:status"),
  start: options => ipcRenderer.invoke("raster:start", options),
  stop: () => ipcRenderer.invoke("raster:stop"),
  devices: () => ipcRenderer.invoke("raster:devices"),
  lookup: query => ipcRenderer.invoke("raster:lookup", query),
  settings: (action,value) => ipcRenderer.invoke("raster:settings",{action,value}),
  updates: action => ipcRenderer.invoke("raster:updates", action),
  openExplorer: () => ipcRenderer.invoke("raster:explorer")
}));

// Count real foreground input, never RPC polling or synthetic events.
let lastInput = -Infinity;
window.addEventListener("pointerdown",event=>{
  if (!event.isTrusted || performance.now()-lastInput<500) return;
  lastInput=performance.now();
  ipcRenderer.invoke("raster:activity").catch(()=>{});
},true);
