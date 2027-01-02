"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {createHash,randomUUID} = require("node:crypto");
const {download,makeReader,newer,stable,sharedRateGate,updateSchedule,RateLimit} = require("./updates.cjs");

const feed = "https://api.github.com/repos/RasterChain/RasterChain/releases/latest";
const releases = "https://github.com/RasterChain/RasterChain/releases/download/";
const marker = "RasterChain-desktop-v1.json";
const hex = /^[0-9a-f]{64}$/;
const hash = data=>createHash("sha256").update(data).digest("hex");
const maxBytes = 96*1024*1024;
function valid(ok) {
  if (!ok) throw Error("The managed CLI could not be verified.");
}

function regular(file,max) {
  const info=fs.lstatSync(file);
  valid(info.isFile() && info.size>0 && info.size<=max);
  return info.size;
}

function atomic(file,bytes,mode=0o600) {
  const tmp=path.join(path.dirname(file),randomUUID()+".part");
  try {
    fs.writeFileSync(tmp,bytes,{mode,flag:"wx",flush:true});
    fs.renameSync(tmp,file);
    if (process.platform==="linux") {
      const fd=fs.openSync(path.dirname(file),"r");
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
  } finally { try { fs.unlinkSync(tmp); } catch {} }
}

function createCliUpdates({dir,bundled,platform,storage,fetch=download,extract,rateGate=sharedRateGate(dir)}) {
  valid(["linux","win32"].includes(platform) && stable.test(bundled.version));
  const arch=platform==="win32"?"windows-amd64":"linux-amd64";
  const name="RasterChain-"+arch+".zip";
  const folder=path.join(dir,"managed-cli");
  const receipt=path.join(folder,"selected.bin");
  const preference=path.join(dir,"cli-update-checks.json");
  const filename=h=>path.join(folder,h+(platform==="win32"?".exe":""));
  let controller,busy=false,closed=false,working;
  const read=makeReader(fetch,()=>controller.signal,rateGate);
  const state={current:bundled.version,enabled:true,phase:"idle",message:"",canRestore:fs.existsSync(receipt)};
  const schedule=updateSchedule(action,()=>state.enabled && !busy,rateGate,30000,"cli");
  if(schedule.checkedAt) state.checkedAt=schedule.checkedAt;
  let inspected=false,activeFile;
  for (const file of [preference,path.join(dir,"update-checks.json")]) {
    try {regular(file,1024);state.enabled=JSON.parse(fs.readFileSync(file,"utf8")).enabled===true;break;}
    catch(e){if(e.code!=="ENOENT"){state.enabled=false;break;}}
  }

  function secure() {
    return storage?.isEncryptionAvailable() &&
      (platform==="win32" || ["gnome_libsecret","kwallet","kwallet5","kwallet6"].includes(storage.getSelectedStorageBackend?.()));
  }
  function descriptor() {
    try {
      valid(fs.lstatSync(folder).isDirectory());
      regular(receipt,16384);
    } catch(e) {if (e.code==="ENOENT") return bundled; throw e;}
    valid(secure());
    const row=JSON.parse(storage.decryptString(fs.readFileSync(receipt)));
    valid(row?.schema===1 && row.chainId===45780 && row.platform===arch &&
      typeof row.version==="string" && stable.test(row.version) && typeof row.sha256==="string" &&
      hex.test(row.sha256) && Number.isSafeInteger(row.bytes) && row.bytes>0 && row.bytes<=maxBytes);
    if (!newer(row.version,bundled.version)) return bundled;
    return {...row,file:filename(row.sha256)};
  }

  // Only a packaged digest or an OS-protected receipt can select a client.
  // Never use a renderer-supplied executable path, URL or command line.
  function select() {
    const row=descriptor();
    inspected=true;
    if (row!==bundled) {
      valid(regular(row.file,maxBytes)===row.bytes && hash(fs.readFileSync(row.file))===row.sha256);
    }
    activeFile=row.file;
    state.current=row.version;
    if (state.phase==="ready" && state.version===row.version) {
      state.phase="current";
      state.message="This version is selected for Desktop.";
    }
    return {...row};
  }

  function asset(release,file,max) {
    const rows=release.assets.filter(a=>a.name===file);
    valid(rows.length===1);
    const a=rows[0];
    valid(a.state==="uploaded" && a.browser_download_url===releases+release.tag_name+"/"+file &&
      /^sha256:[a-f0-9]{64}$/.test(a.digest) && Number.isSafeInteger(a.size) && a.size>0 && a.size<=max);
    return a;
  }
  async function latest() {
    const data=JSON.parse(await read(feed,1024*1024));
    valid(data.draft===false && data.prerelease===false && Array.isArray(data.assets) &&
      typeof data.tag_name==="string" && data.tag_name.startsWith("v") && stable.test(data.tag_name.slice(1)));
    return data;
  }
  function note(phase,message) {state.phase=phase;state.message=message;}
  async function check() {
    controller=new AbortController();
    note("checking","");
    state.checkedAt=schedule.begin();
    const prior=descriptor();
    // A download is staged until select() runs on an explicit client start.
    inspected=true;
    const release=await latest();
    const version=release.tag_name.slice(1);
    if(!newer(version,prior.version)) {
      if (prior!==bundled) valid(regular(prior.file,maxBytes)===prior.bytes && hash(fs.readFileSync(prior.file))===prior.sha256);
      if (prior.version!==state.current) {
        state.version=prior.version;
        return note("ready","Your running client will not be interrupted.");
      }
      return note("current","No newer stable CLI is available.");
    }
    state.version=version;
    if(release.immutable!==true || !release.assets.some(a=>a.name===marker)) {
      return note("incompatible","The release lacks immutable Desktop compatibility metadata. The existing client is unchanged.");
    }
    if(!secure()) return note("incompatible","Unlock your system keyring to enable verified CLI upgrades.");
    const sums=asset(release,"SHA256SUMS",32768);
    const meta=asset(release,marker,8192);
    const archive=asset(release,name,64*1024*1024);
    const lines=(await read(sums.browser_download_url,sums.size,sums)).trimEnd().split(/\r?\n/);
    const checksums=new Map();
    for(const line of lines) {
      const match=/^([a-f0-9]{64})  ([A-Za-z0-9._-]+)$/.exec(line);
      valid(match && !checksums.has(match[2]));
      checksums.set(match[2],match[1]);
    }
    for(const a of [meta,archive]) valid(a.digest==="sha256:"+checksums.get(a.name));
    const doc=JSON.parse(await read(meta.browser_download_url,meta.size,meta));
    const expected=doc?.platforms?.[arch];
    valid(doc.schema===1 && doc.chainId===45780 && doc.version===version && typeof expected?.sha256==="string" &&
      hex.test(expected.sha256) && Number.isSafeInteger(expected.bytes) && expected.bytes>0 && expected.bytes<=maxBytes);
    note("downloading","Your current session will keep using its original CLI.");
    const zip=await read(archive.browser_download_url,archive.size,archive,null,true);
    const bytes=(extract || require("./cli-archive.cjs").extractCore)(zip,platform,expected);
    valid(Buffer.isBuffer(bytes) && bytes.length===expected.bytes && hash(bytes)===expected.sha256);
    const final=await latest();
    valid(final.tag_name===release.tag_name && final.immutable===true);
    for(const a of [sums,meta,archive]){
      const again=asset(final,a.name,a.size);
      valid(again.digest===a.digest && again.size===a.size);
    }
    if(closed) return;
    fs.mkdirSync(folder,{recursive:true,mode:0o700});
    valid(fs.lstatSync(folder).isDirectory());
    const record={schema:1,chainId:45780,platform:arch,version,sha256:expected.sha256,bytes:expected.bytes};
    const sealed=storage.encryptString(JSON.stringify(record));
    valid(storage.decryptString(sealed)===JSON.stringify(record));
    const target=filename(expected.sha256);
    if(target===activeFile || target===prior.file) {
      valid(regular(target,maxBytes)===expected.bytes && hash(fs.readFileSync(target))===expected.sha256);
    } else atomic(target,bytes,0o700);
    valid(regular(target,maxBytes)===expected.bytes && hash(fs.readFileSync(target))===expected.sha256);
    atomic(receipt,sealed);
    state.canRestore=true;
    try {
      for(const entry of fs.readdirSync(folder,{withFileTypes:true})){
        const full=path.join(folder,entry.name);
        if(entry.isFile() && /^(?:[a-f0-9]{64}(?:\.exe)?|[a-f0-9-]{36}\.part)$/.test(entry.name) &&
           ![target,prior.file,activeFile].includes(full)) fs.unlinkSync(full);
      }
    } catch {}
    note("ready","The update will apply on the next node or miner start. No restart is required.");
  }

  async function action(name) {
    if (!inspected && state.canRestore && !closed && !busy) {
      inspected=true;
      try { state.current=descriptor().version; }
      catch { note("error","The saved CLI record could not be read. Unlock the keyring or choose Use bundled CLI."); }
    }
    if(closed || name==="status") return {...state};
    if(busy) throw Error("Wait for the current check to finish.");
    busy=true;
    working=perform(name);
    return working;
  }
  async function perform(name) {
    try {
      if(name==="check") await check();
      else if(name==="enable" || name==="disable") {
        fs.mkdirSync(dir,{recursive:true,mode:0o700});
        atomic(preference,JSON.stringify({enabled:name==="enable"}));
        state.enabled=name==="enable";
      }
    } catch (error) {
      if(!closed) note("error",error instanceof RateLimit?error.message:name==="check"?
        "Unable to verify the CLI update. Check the network, disk space and system keyring.":"Could not save the CLI update preference.");
    } finally {busy=false;if(!closed)schedule.retry();}
    return {...state};
  }
  function restore(){
    valid(!busy && !closed && fs.lstatSync(folder).isDirectory());
    atomic(preference,JSON.stringify({enabled:false}));
    state.enabled=false;
    schedule.retry();
    fs.unlinkSync(receipt);
    state.current=bundled.version;
    state.canRestore=false;
    state.version=undefined;
    note("idle","The bundled CLI will be used. Automatic CLI checks are off.");
    return {...state};
  }
  async function close(){closed=true;schedule.close();controller?.abort();await working;}
  return {action,start:schedule.start,close,isBusy:()=>busy,select,restore};
}
module.exports={createCliUpdates};
