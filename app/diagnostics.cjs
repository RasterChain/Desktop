"use strict";

const fs = require("node:fs");
const path = require("node:path");

const maxEvents = 64;
const maxBytes = 8192;
const lifecycleEvents = new Set([
  "node-start", "node-stop", "node-error",
  "miner-start", "miner-stop", "miner-error",
  "client-forced-stop", "renderer-gone", "desktop-error"
]);
const storedEvents = new Set([...lifecycleEvents, "desktop-start", "desktop-stop", "unclean-exit"]);
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function readState(filename) {
  const info = fs.lstatSync(filename);
  if (!info.isFile() || info.size > maxBytes) return null;
  const fd = fs.openSync(filename, "r");
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > maxBytes) return null;
    const state = JSON.parse(buffer.toString("utf8", 0, size));
    if (typeof state?.dirty !== "boolean" || !Array.isArray(state.events)) return null;
    const events = state.events.slice(-maxEvents).filter(event =>
      storedEvents.has(event?.type) && typeof event.at === "string" && timestamp.test(event.at)
    ).map(({type, at}) => ({type, at}));
    return {dirty: state.dirty, events};
  } finally {
    fs.closeSync(fd);
  }
}

// Open once after taking the Electron single-instance lock for this profile.
function openDiagnostics(directory) {
  const filename = path.join(directory, "desktop-diagnostics-v1.json");
  const temporary = filename + ".tmp";
  let previous;
  try { previous = readState(filename); } catch {}
  const recoveredFromUncleanExit = previous?.dirty === true;
  const events = previous?.events ?? [];
  let storageAvailable = false;
  let closed = false;

  function append(type) {
    events.push({type, at: new Date().toISOString()});
    if (events.length > maxEvents) events.shift();
  }

  function persist() {
    try {
      fs.mkdirSync(directory, {recursive: true, mode: 0o700});
      try { fs.unlinkSync(temporary); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const fd = fs.openSync(temporary, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({dirty: !closed, events}));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, filename);
      storageAvailable = true;
    } catch {
      storageAvailable = false;
    }
    return storageAvailable;
  }

  if (recoveredFromUncleanExit) append("unclean-exit");
  append("desktop-start");
  persist();

  return {
    record(type) {
      if (closed || !lifecycleEvents.has(type)) return false;
      append(type);
      return persist();
    },
    snapshot() {
      return {recoveredFromUncleanExit, storageAvailable, events: events.map(event => ({...event}))};
    },
    close() {
      if (closed && storageAvailable) return true;
      if (!closed) append("desktop-stop");
      closed = true;
      return persist();
    }
  };
}

module.exports = {openDiagnostics};
