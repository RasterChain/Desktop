"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {createCliUpdates} = require("../app/cli-updates.cjs");

const feed = "https://api.github.com/repos/RasterChain/RasterChain/releases/latest";
const base = "https://github.com/RasterChain/RasterChain/releases/download/";
const marker = "RasterChain-desktop-v1.json";
const sums = "SHA256SUMS";
const sha = data=>createHash("sha256").update(data).digest("hex");

// All file contents are inert. ZIP decoding is independently covered by
// cli-archive.test.cjs; here it is injected to check the handoff and selection.
function release(platform,version) {
  const target = platform==="linux" ? "linux-amd64" : "windows-amd64";
  const name = "RasterChain-"+target+".zip";
  const core = Buffer.from(("Synthetic CLI "+target+" "+version+"\n").repeat(128));
  const zip = Buffer.from(("Synthetic archive "+target+" "+version+"\n").repeat(32));
  const expected = {bytes:core.length,sha256:sha(core)};
  const manifest = {schema:1,chainId:45780,version,platforms:{[target]:expected}};
  const files = new Map();
  const metadata = {tag_name:"v"+version,draft:false,prerelease:false,immutable:true,assets:[]};
  const url = file=>base+"v"+version+"/"+file;
  const asset = file=>metadata.assets.find(row=>row.name===file);
  function put(file,bytes) {
    files.set(file,bytes);
    metadata.assets=metadata.assets.filter(row=>row.name!==file);
    metadata.assets.push({name:file,state:"uploaded",size:bytes.length,
      digest:"sha256:"+sha(bytes),browser_download_url:url(file)});
  }
  function advertise() {
    put(name,zip);
    put(marker,Buffer.from(JSON.stringify(manifest)+"\n"));
    put(sums,Buffer.from([name,marker].map(file=>sha(files.get(file))+"  "+file+"\n").join("")));
  }
  advertise();
  return {metadata,name,core,zip,expected,files,asset,manifest,put,advertise,url,version};
}

function response(url,bytes) {
  const result = new Response(bytes,{headers:{"content-length":String(bytes.length),
    "content-type":url===feed ? "application/json" : "application/octet-stream"}});
  Object.defineProperty(result,"url",{value:url});
  return result;
}

async function fixture(t,platform="linux",version="1.0.5") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"cli-update-check-"));
  const dir = path.join(root,"profile");
  const file = path.join(root,platform==="linux" ? "bundled" : "bundled.exe");
  const original = Buffer.from("Synthetic bundled CLI\n".repeat(80));
  const bundled = {file,version:"1.0.4",sha256:sha(original)};
  await fs.mkdir(dir,{mode:0o700});
  await fs.writeFile(file,original,{mode:0o700});
  let client;
  t.after(async()=>{
    client?.close();
    await fs.rm(root,{recursive:true,force:true});
  });
  const f = {release:release(platform,version),dir,bundled,requests:[],extractions:[],sealed:new Map()};
  // Opaque process-local test handles. Restart reuses the same pretend OS
  // store. An unknown or modified handle never returns plaintext.
  const storage = {
    isEncryptionAvailable:()=>!f.locked,
    getSelectedStorageBackend:()=>f.backend ?? (platform==="linux" ? "gnome_libsecret" : "dpapi"),
    encryptString(value) {
      assert.equal(typeof value,"string");
      const handle = "mock-storage-handle-"+f.sealed.size;
      f.sealed.set(handle,value);
      return Buffer.from(handle);
    },
    decryptString(bytes) {
      const handle = Buffer.from(bytes).toString();
      if (!f.sealed.has(handle)) throw Error("Unrecognized storage handle");
      return f.sealed.get(handle);
    }
  };
  const options = {
    dir,bundled,platform,storage,
    async fetch(input) {
      const url=String(input);
      f.requests.push(url);
      if (url===feed) {
        const data=f.feedOverride?.(f.release.metadata) ?? f.release.metadata;
        return response(url,Buffer.from(JSON.stringify(data)));
      }
      for (const [file,data] of f.release.files) {
        if (url===f.release.url(file)) return f.intercept?.(file,data) ?? response(url,data);
      }
      throw Error("Unexpected request outside synthetic CLI release");
    },
    extract(bytes,system,expected) {
      f.extractions.push({system,expected,hash:sha(bytes)});
      return Buffer.from(f.release.core);
    }
  };
  f.restart = ()=>{ client?.close(); client=createCliUpdates(options); };
  f.action = name=>client.action(name);
  f.select = ()=>client.select();
  f.restore = ()=>client.restore();
  f.restart();
  return f;
}

for (const platform of ["linux","win32"]) {
  test(platform+" stages only the verified CLI and reuses it after offline restart",async t=>{
    const f=await fixture(t,platform);
    const r=f.release;
    assert.deepEqual(f.select(),f.bundled);
    assert.equal((await f.action("check")).phase,"ready");
    assert.deepEqual(new Set(f.requests),new Set([feed,r.url(sums),r.url(marker),r.url(r.name)]));
    assert.deepEqual(f.extractions,[{system:platform,expected:r.expected,hash:sha(r.zip)}]);
    const selected=f.select();
    assert.equal(selected.version,r.version);
    assert.equal(selected.sha256,r.expected.sha256);
    assert.ok(path.resolve(selected.file).startsWith(f.dir+path.sep));
    assert.deepEqual(await fs.readFile(selected.file),r.core);
    assert.equal(sha(await fs.readFile(f.bundled.file)),f.bundled.sha256);
    assert.ok(f.sealed.size>0);
    f.requests.length=0;
    f.restart();
    assert.deepEqual(f.select(),selected);
    assert.deepEqual(f.requests,[]);
  });
}

test("CLI automatic-check preference survives restart",async t=>{
  const f=await fixture(t);
  await f.action("disable");
  f.restart();
  assert.equal((await f.action("status")).enabled,false);
  await f.action("enable");
  f.restart();
  assert.equal((await f.action("status")).enabled,true);
  assert.deepEqual(f.requests,[]);
});

test("prior Desktop update opt-out remains effective until a CLI choice is saved",async t=>{
  const f=await fixture(t);
  const prior=path.join(f.dir,"update-checks.json");
  await fs.writeFile(prior,JSON.stringify({enabled:false}));
  f.restart();
  assert.equal((await f.action("status")).enabled,false);
  await f.action("enable");
  f.restart();
  assert.equal((await f.action("status")).enabled,true);
  assert.equal(JSON.parse(await fs.readFile(prior,"utf8")).enabled,false);
  assert.deepEqual(f.requests,[]);
});

test("a plaintext keyring backend cannot stage an automatic update",async t=>{
  const f=await fixture(t);
  f.backend="basic_text";
  assert.equal((await f.action("check")).phase,"incompatible");
  assert.equal(f.sealed.size,0);
  assert.deepEqual(f.extractions,[]);
  assert.deepEqual(f.select(),f.bundled);
});

test("a locked keyring cannot silently select another core",async t=>{
  const f=await fixture(t);
  assert.equal((await f.action("check")).phase,"ready");
  const active=f.select();
  f.locked=true;
  assert.throws(()=>f.select());
  f.locked=false;
  assert.deepEqual(f.select(),active);
});

for (const version of ["1.0.4","1.0.3","0.99.99"]) {
  test("feed "+version+" requires no download",async t=>{
    const f=await fixture(t,"linux",version);
    assert.equal((await f.action("check")).phase,"current");
    assert.deepEqual(f.requests,[feed]);
    assert.deepEqual(f.select(),f.bundled);
  });
}

for (const [label,change] of [
  ["mutable release",r=>{r.metadata.immutable=false;}],
  ["missing Desktop compatibility marker",r=>{r.metadata.assets=r.metadata.assets.filter(a=>a.name!==marker);}]
]) {
  test(label+" keeps bundled selection",async t=>{
    const f=await fixture(t);
    change(f.release);
    assert.equal((await f.action("check")).phase,"incompatible");
    assert.ok(!f.requests.includes(f.release.url(f.release.name)));
    assert.deepEqual(f.extractions,[]);
    assert.deepEqual(f.select(),f.bundled);
  });
}

for (const file of [sums,marker,"RasterChain-linux-amd64.zip"]) {
  test("same-length corruption of "+file+" fails verification",async t=>{
    const f=await fixture(t);
    const bytes=f.release.files.get(file);
    bytes[0]^=1;
    assert.equal((await f.action("check")).phase,"error");
    assert.deepEqual(f.extractions,[]);
    f.restart();
    assert.deepEqual(f.select(),f.bundled);
  });
}

for (const [label,change] of [
  ["wrong chain",r=>{r.manifest.chainId=1;r.advertise();}],
  ["wrong compatibility version",r=>{r.manifest.version="1.0.6";r.advertise();}],
  ["incorrect marker checksum",r=>r.put(sums,Buffer.from(r.files.get(sums).toString().replace(sha(r.files.get(marker)),"0".repeat(64))))],
  ["missing archive checksum",r=>r.put(sums,Buffer.from(sha(r.files.get(marker))+"  "+marker+"\n"))],
  ["missing archive digest",r=>{delete r.asset(r.name).digest;}],
  ["duplicate archive",r=>r.metadata.assets.push({...r.asset(r.name)})],
  ["different repository",r=>{r.asset(r.name).browser_download_url=r.url(r.name).replace("/RasterChain/RasterChain/","/RasterChain/Desktop/");}]
]) {
  test("rejects "+label+" before extraction",async t=>{
    const f=await fixture(t);
    change(f.release);
    assert.ok(["error","incompatible"].includes((await f.action("check")).phase));
    assert.deepEqual(f.extractions,[]);
    assert.ok(f.requests.every(url=>url===feed || url.startsWith(base)));
    assert.deepEqual(f.select(),f.bundled);
  });
}

test("older feed or failed newer download preserves the selected verified CLI",async t=>{
  const f=await fixture(t,"linux","1.0.10");
  assert.equal((await f.action("check")).phase,"ready");
  const active=f.select();
  f.release=release("linux","1.0.9");
  assert.equal((await f.action("check")).phase,"current");
  assert.deepEqual(f.select(),active);
  f.release=release("linux","1.0.11");
  f.intercept=(file,data)=>file===f.release.name ? response(f.release.url(file),data.subarray(0,50)) : undefined;
  assert.equal((await f.action("check")).phase,"error");
  f.restart();
  assert.deepEqual(f.select(),active);
});

test("extracted bytes must independently match the release compatibility marker",async t=>{
  const f=await fixture(t);
  f.release.core[0]^=1;
  assert.equal((await f.action("check")).phase,"error");
  assert.equal(f.extractions.length,1);
  assert.equal(f.sealed.size,0);
  assert.deepEqual(f.select(),f.bundled);
});

test("release changing before the final check cannot become selected",async t=>{
  const f=await fixture(t);
  let count=0;
  f.feedOverride=data=>++count===1 ? data : {...data,tag_name:"v1.0.6"};
  assert.equal((await f.action("check")).phase,"error");
  assert.equal(count,2);
  assert.equal(f.sealed.size,0);
  assert.deepEqual(f.select(),f.bundled);
});

test("changed CLI bytes are never selected or silently downgraded",async t=>{
  const f=await fixture(t);
  assert.equal((await f.action("check")).phase,"ready");
  const {file}=f.select();
  const bytes=await fs.readFile(file);
  bytes[bytes.length-1]^=1;
  await fs.chmod(file,0o700);
  await fs.writeFile(file,bytes);
  assert.throws(()=>f.select());
  f.restart();
  assert.throws(()=>f.select());
});

test("changed OS storage record blocks selection immediately and after restart",async t=>{
  const f=await fixture(t);
  assert.equal((await f.action("check")).phase,"ready");
  assert.equal(f.select().version,f.release.version);
  const file=path.join(f.dir,"managed-cli","selected.bin");
  const data=await fs.readFile(file);
  assert.ok(f.sealed.has(data.toString()));
  data[0]^=1;
  await fs.writeFile(file,data);
  assert.throws(()=>f.select());
  f.restart();
  assert.throws(()=>f.select());
});
test("user-approved fallback restores the bundled core and disables auto checks",async t=>{
  const f=await fixture(t);
  assert.equal((await f.action("check")).phase,"ready");
  assert.equal(f.select().version,"1.0.5");
  assert.equal(f.restore().enabled,false);
  f.restart();
  assert.deepEqual(f.select(),f.bundled);
  assert.equal((await f.action("status")).enabled,false);
});
