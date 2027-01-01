"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {createUpdates} = require("../app/updates.cjs");

const api = "https://api.github.com/repos/RasterChain/Desktop/releases/latest";
const base = "https://github.com/RasterChain/Desktop/releases/download/";
const checksum = "SHA256SUMS";
const sha = bytes=>crypto.createHash("sha256").update(bytes).digest("hex");

// No executable inputs, network requests, external programs or real installers.
function release(version="1.0.1") {
  const tag = "v"+version;
  const windows = "RasterChain-Desktop-Setup-"+version+"-x64.exe";
  const linux = "rasterchain-desktop_"+version+"_amd64.deb";
  const files = new Map([
    ["Desktop-source-"+tag+".zip",Buffer.from("synthetic source")],
    [windows,Buffer.concat([Buffer.from("MZ"),Buffer.alloc(65536,0x57)])],
    [linux,Buffer.concat([Buffer.from("!<arch>\n"),Buffer.alloc(65536,0x4c)])],
    ["RasterChain-Desktop-linux-amd64.zip",Buffer.from("synthetic linux portable")],
    ["RasterChain-Desktop-windows-amd64.zip",Buffer.from("synthetic windows portable")]
  ]);
  const manifest = Array.from(files,([name,data])=>sha(data)+"  "+name+"\n").join("");
  files.set(checksum,Buffer.from(manifest));
  const assets = Array.from(files,([name,data])=>({
    name,size:data.length,digest:"sha256:"+sha(data),state:"uploaded",
    browser_download_url:base+tag+"/"+name
  }));
  const feed = {tag_name:tag,draft:false,prerelease:false,immutable:true,assets};
  const asset = name=>feed.assets.find(row=>row.name===name);
  function replaceManifest(text) {
    const bytes = Buffer.from(text);
    files.set(checksum,bytes);
    Object.assign(asset(checksum),{size:bytes.length,digest:"sha256:"+sha(bytes)});
  }
  return {feed,files,windows,linux,manifest,asset,replaceManifest};
}

function response(url,bytes,type="application/octet-stream") {
  const result = new Response(bytes,{headers:{"content-length":String(bytes.length),"content-type":type}});
  Object.defineProperty(result,"url",{value:url});
  return result;
}

async function fixture(t,kind="windows",version="1.0.1") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),"desktop-updates-"));
  const f = {...release(version),dir,requests:[],installs:[],opened:0};
  const options = {
    dir,current:"1.0.0",kind,
    async fetch(input) {
      const url = String(input);
      f.requests.push(url);
      if (url===api) return response(url,Buffer.from(JSON.stringify(f.feed)),"application/json");
      for (const [name,bytes] of f.files) {
        if (url!==base+"v"+version+"/"+name) continue;
        return f.intercept?.(url,name,bytes) ?? response(url,bytes);
      }
      throw Error("Unexpected request outside the test release");
    },
    async install(file,offered) {
      f.installs.push({file,offered});
      return false;
    },
    releases() { f.opened++; }
  };
  let client = createUpdates(options);
  f.action = name=>client.action(name);
  f.restart = ()=>{ client.close(); client=createUpdates(options); };
  t.after(async()=>{
    client.close();
    await fs.rm(dir,{recursive:true,force:true});
  });
  return f;
}

for (const kind of ["windows","linux"]) {
  test(kind+" checks both digests, requires approval and rechecks the staged file",async t=>{
    const f = await fixture(t,kind);
    assert.equal((await f.action("check")).phase,"ready");
    assert.equal(f.installs.length,0);
    const expected = f[kind];
    assert.deepEqual(f.requests.slice().sort(),[api,f.asset(checksum).browser_download_url,
      f.asset(expected).browser_download_url].sort());
    assert.equal((await f.action("install")).phase,"ready");
    assert.equal(f.installs.length,1);
    const {file,offered} = f.installs[0];
    assert.ok(["1.0.1","v1.0.1"].includes(offered));
    assert.equal(path.basename(file),expected);
    assert.ok(path.resolve(file).startsWith(f.dir+path.sep));
    const bytes = await fs.readFile(file);
    assert.equal(sha(bytes),sha(f.files.get(expected)));
    bytes[bytes.length-1] ^= 1;
    await fs.writeFile(file,bytes);
    assert.equal((await f.action("install")).phase,"error");
    assert.equal(f.installs.length,1);
  });
}

test("disabled preference survives restart without background checks",async t=>{
  const f = await fixture(t);
  await f.action("disable");
  f.restart();
  assert.equal((await f.action("status")).enabled,false);
  assert.deepEqual(f.requests,[]);
  await f.action("enable");
  f.restart();
  assert.equal((await f.action("status")).enabled,true);
});

for (const tag of ["1.0.0","0.9.9","0.99.99"]) {
  test("no download for current or stale release "+tag,async t=>{
    const f = await fixture(t,"windows",tag);
    assert.equal((await f.action("check")).phase,"current");
    assert.deepEqual(f.requests,[api]);
    assert.equal(f.installs.length,0);
  });
}

for (const kind of ["portable","windows"]) {
  test(kind==="portable"?"portable updates stay manual":"mutable releases stay manual",async t=>{
    const f = await fixture(t,kind,"1.0.10");
    if (kind==="windows") f.feed.immutable=false;
    assert.equal((await f.action("check")).phase,"manual");
    assert.deepEqual(f.requests,[api]);
    assert.equal(f.opened,0);
    assert.equal(f.installs.length,0);
    await f.action("releases");
    assert.equal(f.opened,1);
  });
}

for (const [reason,change] of [
  ["draft",f=>{f.feed.draft=true;}],
  ["prerelease",f=>{f.feed.prerelease=true;}],
  ["unparseable tag",f=>{f.feed.tag_name="v1.0.1/other";}],
  ["missing manifest",f=>{f.feed.assets=f.feed.assets.filter(row=>row.name!==checksum);}],
  ["missing installer",f=>{f.feed.assets=f.feed.assets.filter(row=>row.name!==f.windows);}],
  ["duplicate installer",f=>f.feed.assets.push({...f.asset(f.windows)})],
  ["unpublished installer",f=>{f.asset(f.windows).state="starter";}],
  ["wrong release URL",f=>{f.asset(f.windows).browser_download_url=base+"v0.9.9/"+f.windows;}],
  ["foreign asset URL",f=>{f.asset(checksum).browser_download_url="https://invalid.example/SHA256SUMS";}],
  ["missing installer digest",f=>{delete f.asset(f.windows).digest;}],
  ["missing manifest digest",f=>{delete f.asset(checksum).digest;}],
  ["invalid package size",f=>{f.asset(f.windows).size=-1;}],
  ["incorrect installer digest",f=>{f.asset(f.windows).digest="sha256:"+"0".repeat(64);}],
  ["modified manifest bytes",f=>{f.files.get(checksum)[0]^=1;}],
  ["inconsistent checksums",f=>f.replaceManifest(f.manifest.replace(sha(f.files.get(f.windows)),"0".repeat(64)))],
  ["duplicate checksum entry",f=>f.replaceManifest(f.manifest+sha(f.files.get(f.windows))+"  "+f.windows+"\n")],
  ["missing checksum entry",f=>f.replaceManifest(f.manifest.split("\n").filter(line=>!line.endsWith(f.windows)).join("\n"))],
  ["corrupted downloaded installer",f=>{f.files.get(f.windows)[100]^=1;}],
  ["short download",f=>{f.files.set(f.windows,f.files.get(f.windows).subarray(0,40));}]
]) {
  test("rejects "+reason,async t=>{
    const f = await fixture(t);
    change(f);
    assert.equal((await f.action("check")).phase,"error");
    assert.equal(f.installs.length,0);
    assert.equal(f.opened,0);
    assert.ok(f.requests.every(url=>url===api || url.startsWith(base+"v1.0.1/")));
  });
}

test("refuses an untrusted redirect without requesting the target",async t=>{
  const f = await fixture(t);
  const target = "https://invalid.example/download";
  f.intercept=(_url,name)=>name===f.windows ? Response.redirect(target,302) : undefined;
  assert.equal((await f.action("check")).phase,"error");
  assert.ok(!f.requests.includes(target));
  assert.equal(f.installs.length,0);
});

test("interrupted response never reaches install and a fresh check recovers",async t=>{
  const f = await fixture(t);
  f.intercept=(url,name,bytes)=>{
    if (name!==f.windows) return;
    let first=true;
    const body = new ReadableStream({
      pull(controller) {
        if (first) { first=false; controller.enqueue(bytes.subarray(0,64)); }
        else controller.error(new Error("Interrupted test response"));
      }
    });
    const result = new Response(body,{headers:{"content-length":String(bytes.length)}});
    Object.defineProperty(result,"url",{value:url});
    return result;
  };
  assert.equal((await f.action("check")).phase,"error");
  assert.equal(f.installs.length,0);
  f.intercept=undefined;
  assert.equal((await f.action("check")).phase,"ready");
  assert.equal(f.installs.length,0);
  assert.equal(f.requests.filter(url=>url===f.asset(f.windows).browser_download_url).length,2);
});

test("release withdrawn before install leaves the wallet and installer untouched",async t=>{
  const f=await fixture(t);
  assert.equal((await f.action("check")).phase,"ready");
  f.feed.immutable=false;
  assert.equal((await f.action("install")).phase,"error");
  assert.equal(f.installs.length,0);
});

test("old cached installers and interrupted downloads are pruned without touching other files",async t=>{
  const f=await fixture(t);
  const folder=path.join(f.dir,"updates");
  await fs.mkdir(folder,{recursive:true});
  const old=path.join(folder,"RasterChain-Desktop-Setup-0.9.9-x64.exe");
  const partial=path.join(folder,crypto.randomUUID()+".part");
  const unrelated=path.join(folder,"notes.txt");
  for (const file of [old,partial,unrelated]) await fs.writeFile(file,"sentinel");
  assert.equal((await f.action("check")).phase,"ready");
  for (const file of [old,partial]) await assert.rejects(fs.stat(file),{code:"ENOENT"});
  assert.equal(await fs.readFile(unrelated,"utf8"),"sentinel");
});
