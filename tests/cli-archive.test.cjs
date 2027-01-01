"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const {createHash} = require("node:crypto");
const {crc32,deflateRawSync} = require("node:zlib");
const {extractCore} = require("../app/cli-archive.cjs");

// Inert bytes only. Model the release writer's ZIP32 local/central records.
function fixture(platform="linux",options={}) {
  const core = Buffer.from("Synthetic "+platform+" CLI fixture\n".repeat(100));
  const expected = {bytes:core.length,sha256:createHash("sha256").update(core).digest("hex")};
  const names = [platform==="win32" ? "RasterChain.exe" : "RasterChain","README.md",
    "licenses/Core-Geth.COPYING","licenses/Core-Geth.COPYING.LESSER",
    "licenses/Core-Geth.NOTICE","licenses/ethash.LICENSE"];
  if (options.second) names[1] = options.second;
  const files = [], entries = [];
  let position = 0;
  for (const [i,name] of names.entries()) {
    const data = i ? Buffer.from("Inert notice "+i) : core;
    let packed = deflateRawSync(data);
    if (!i && options.tail) packed = Buffer.concat([packed,Buffer.from("ignored")]);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20,4);
    header.writeUInt16LE(8,8);
    header.writeUInt16LE(0x5e21,12);
    header.writeUInt32LE(crc32(data),14);
    header.writeUInt32LE(packed.length,18);
    header.writeUInt32LE(data.length,22);
    header.writeUInt16LE(name.length,26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(0x0314,4);
    header.copy(directory,6,4);
    directory.writeUInt16LE(i ? 0x8180 : 0x81c0,40);
    directory.writeUInt32LE(position,42);
    files.push(header,Buffer.from(name),packed);
    entries.push(directory,Buffer.from(name));
    position += header.length + name.length + packed.length;
  }
  const listing = Buffer.concat(entries);
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(names.length,8);
  footer.writeUInt16LE(names.length,10);
  footer.writeUInt32LE(listing.length,12);
  footer.writeUInt32LE(position,16);
  return {core,expected,zip:Buffer.concat([...files,listing,footer]),
    directory:position,second:position+46+names[0].length,end:position+listing.length};
}

for (const platform of ["win32","linux"]) {
  test(platform+" returns only the pinned CLI bytes for that platform",()=>{
    const {zip,expected,core} = fixture(platform);
    const actual = extractCore(zip,platform,expected);
    assert.ok(Buffer.isBuffer(actual));
    assert.deepEqual(actual,core);
    const other = platform==="linux" ? "win32" : "linux";
    assert.throws(()=>extractCore(zip,other,expected),/verification failed/);
  });
}

test("validates expected metadata, input type and package boundaries",()=>{
  const {zip,expected} = fixture();
  for (const metadata of [undefined,{}, {...expected,bytes:0},{...expected,bytes:96*1024*1024+1},
    {...expected,bytes:expected.bytes-1},{...expected,sha256:"0".repeat(64)},
    {...expected,sha256:"not a digest"}]) {
    assert.throws(()=>extractCore(zip,"linux",metadata),/verification failed/);
  }
  for (const bytes of [undefined,new Uint8Array(zip),zip.subarray(0,21),zip.subarray(0,-1),
    Buffer.concat([zip,Buffer.of(1)])]) {
    assert.throws(()=>extractCore(bytes,"linux",expected),/verification failed/);
  }
  assert.throws(()=>extractCore(zip,"darwin",expected),/verification failed/);
});

test("rejects duplicate, wrong-case, unexpected or non-root names and trailing compressed bytes",()=>{
  for (const second of ["RasterChain","rasterchain","RasterChain.exe","../README.md","/README.md","bin/RasterChain"]) {
    const {zip,expected} = fixture("linux",{second});
    assert.throws(()=>extractCore(zip,"linux",expected),/verification failed/);
  }
  const {zip,expected} = fixture("linux",{tail:true});
  assert.throws(()=>extractCore(zip,"linux",expected),/verification failed/);
});

test("rejects malformed or ambiguous ZIP structures before returning bytes",()=>{
  const {zip,expected,directory:d,second:s,end:e} = fixture();
  for (const offset of [
    0,4,6,8,14,18,22,26,28,30,41, // local record, name or compressed bytes
    d,d+4,d+6,d+8,d+10,d+16,d+20,d+24,d+28,d+30,d+32,d+34,d+42,d+46,
    s+8,s+42,s+46, // non-executable entry
    e,e+4,e+6,e+8,e+10,e+12,e+16,e+20
  ]) {
    const modified = Buffer.from(zip);
    modified[offset] ^= 1;
    assert.throws(()=>extractCore(modified,"linux",expected),/verification failed/,"offset "+offset);
  }
  for (const [offset,value] of [[d+40,0xa1ff],[s+40,0x41ed]]) {
    const modified = Buffer.from(zip);
    modified.writeUInt16LE(value,offset);
    assert.throws(()=>extractCore(modified,"linux",expected),/verification failed/);
  }
  for (const [offset,value] of [[6,8],[6,1],[8,0],[14,0],[18,0xffffffff]]) {
    const modified = Buffer.from(zip);
    const write = offset < 14 ? "writeUInt16LE" : "writeUInt32LE";
    modified[write](value,offset);
    modified[write](value,d+offset+2);
    assert.throws(()=>extractCore(modified,"linux",expected),/verification failed/);
  }
});

test("inflation is capped even when both size records agree with an undersized pin",()=>{
  const {zip,expected,directory} = fixture();
  zip.writeUInt32LE(8,22);
  zip.writeUInt32LE(8,directory+24);
  assert.throws(()=>extractCore(zip,"linux",{...expected,bytes:8}),/verification failed/);
});
