"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {randomUUID} = require("node:crypto");

const linuxExecutable = "/opt/rasterchain-desktop/RasterChain";
const desktopEntry = [
  "[Desktop Entry]",
  "Type=Application",
  "Name=RasterChain Desktop",
  "TryExec=" + linuxExecutable,
  "Exec=" + linuxExecutable + " --background",
  "Terminal=false",
  "StartupNotify=false",
  ""
].join("\n");

function createStartup({app,kind,platform,executable,configDir}) {
  const windows = platform === "win32" && kind === "windows" &&
    typeof executable === "string" && path.win32.isAbsolute(executable) &&
    typeof app?.getLoginItemSettings === "function" && typeof app?.setLoginItemSettings === "function";
  const linux = platform === "linux" && kind === "linux" && executable === linuxExecutable &&
    typeof configDir === "string" && path.posix.isAbsolute(configDir);
  const supported = windows || linux;
  const directory = linux && path.join(configDir,"autostart");
  const file = linux && path.join(directory,"rasterchain-desktop.desktop");
  const options = () => ({path:executable,args:["--background"]});

  // Only manage the exact entry we generated. Leave custom flags, desktop
  // overrides, unrelated files and symbolic links to the user's session tools.
  function entryState() {
    try {
      if (!fs.lstatSync(directory).isDirectory()) return "foreign";
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.size !== Buffer.byteLength(desktopEntry)) return "foreign";
      return fs.readFileSync(file,"utf8") === desktopEntry ? "ours" : "foreign";
    } catch (error) {
      if (error.code === "ENOENT") return "absent";
      throw error;
    }
  }

  function enabled() {
    if (!supported) return false;
    try {
      if (windows) return app.getLoginItemSettings(options()).openAtLogin === true;
      return entryState() === "ours";
    } catch { return false; }
  }

  function set(value) {
    if (typeof value !== "boolean") throw Error("Choose whether to start Desktop at login.");
    if (!supported) throw Error("Startup requires an installed copy of RasterChain Desktop.");
    if (windows) {
      app.setLoginItemSettings({...options(),openAtLogin:value});
      if (app.getLoginItemSettings(options()).openAtLogin !== value) {
        throw Error("Windows did not apply the change. Check Startup apps in Windows Settings.");
      }
      return;
    }
    const current = entryState();
    if (current === "foreign") throw Error("An existing startup entry was left unchanged. Check your desktop session settings.");
    if (current === "ours") {
      if (!value) fs.unlinkSync(file);
      return;
    }
    if (!value) return;
    fs.mkdirSync(directory,{recursive:true,mode:0o700});
    // Publish a complete entry without replacing a file created concurrently.
    const temporary = path.join(directory,".rasterchain-" + randomUUID() + ".tmp");
    const fd = fs.openSync(temporary,"wx",0o600);
    try {
      try {
        fs.writeFileSync(fd,desktopEntry);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.linkSync(temporary,file);
    } finally { fs.unlinkSync(temporary); }
  }

  return Object.freeze({supported,enabled,set});
}

module.exports = {createStartup};
