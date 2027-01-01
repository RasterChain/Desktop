"use strict";

const fs = require("node:fs");
const path = require("node:path");

const limit = 50;
const maxBytes = 16 * 1024;
const finished = new Set(["stopped", "error", "forced"]);

function timestamp(value) {
  return typeof value === "string" && value.length === 24 && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

function session({startedAt, endedAt, mode, address, devices, cutoff, outcome}) {
  if (!timestamp(startedAt) ||
      (finished.has(outcome) ? !timestamp(endedAt) :
        !["active","interrupted"].includes(outcome) || endedAt !== null) ||
      !["RasterPool","Solo"].includes(mode) ||
      typeof address !== "string" || !/^0x(?!0{40}$)[a-fA-F0-9]{40}$/.test(address) ||
      !Number.isInteger(devices) || devices < 1 || devices > 64 ||
      !Number.isInteger(cutoff) || cutoff < 2 || cutoff > 84) return null;
  return {startedAt, endedAt, mode, address, devices, cutoff, outcome};
}

// One writer per Desktop profile. Only public session details are retained.
function createMiningHistory(userData) {
  const filename = path.join(userData,"mining-history-v1.json");
  const temporary = filename + ".tmp";
  let sessions = [];
  let loaded = false, available = true, damaged = false;

  function save() {
    if (damaged) return false;
    try {
      fs.mkdirSync(userData,{recursive:true,mode:0o700});
      try {
        if (!fs.lstatSync(filename).isFile()) throw Error();
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      // A crash may leave the previous temporary file. Never follow a link.
      try { fs.unlinkSync(temporary); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      fs.writeFileSync(temporary,JSON.stringify({sessions}),{mode:0o600,flag:"wx",flush:true});
      fs.renameSync(temporary,filename);
      available = true;
    } catch { available = false; }
    return available;
  }

  function load() {
    if (loaded) return;
    loaded = true;
    try {
      const info = fs.lstatSync(filename);
      if (!info.isFile() || info.size > maxBytes) throw Error();
      const bytes = Buffer.alloc(info.size);
      const fd = fs.openSync(filename,"r");
      try {
        let offset = 0;
        while (offset < bytes.length) {
          const n = fs.readSync(fd,bytes,offset,bytes.length-offset,null);
          if (!n) throw Error();
          offset += n;
        }
      } finally { fs.closeSync(fd); }
      const saved = JSON.parse(bytes.toString("utf8")).sessions;
      if (!Array.isArray(saved) || saved.length > limit) throw Error();
      const rows = saved.map(session);
      if (rows.some((row,i)=>!row || (i > 0 && row.outcome === "active"))) throw Error();
      sessions = rows;
      if (sessions[0]?.outcome === "active") {
        // The exact time the previous process exited is unknown.
        sessions[0].outcome = "interrupted";
        save();
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        damaged = true;
        available = false;
      }
    }
  }

  return {
    start(options) {
      load();
      if (sessions[0]?.outcome === "active" || typeof options?.pool !== "boolean" ||
          !Array.isArray(options.gpus)) return false;
      const row = session({startedAt:new Date().toISOString(),endedAt:null,
        mode:options.pool ? "RasterPool" : "Solo",address:options.beneficiary,
        devices:options.gpus.length,cutoff:options.cutoff,outcome:"active"});
      if (!row) return false;
      sessions.unshift(row);
      if (sessions.length > limit) sessions.pop();
      return save();
    },
    finish(outcome) {
      load();
      if (!finished.has(outcome) || sessions[0]?.outcome !== "active") return false;
      sessions[0].outcome = outcome;
      sessions[0].endedAt = new Date().toISOString();
      return save();
    },
    snapshot() {
      load();
      return {available,sessions:sessions.map(row=>({...row}))};
    },
    clear() {
      load();
      sessions = sessions.filter(row=>row.outcome === "active");
      damaged = false;
      return save();
    }
  };
}

module.exports = {createMiningHistory};
