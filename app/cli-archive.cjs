"use strict";

const {createHash} = require("node:crypto");
const {crc32,inflateRawSync} = require("node:zlib");

const maxArchive = 64 * 1024 * 1024;
const maxCore = 96 * 1024 * 1024;
const notices = ["README.md","licenses/Core-Geth.COPYING","licenses/Core-Geth.COPYING.LESSER",
  "licenses/Core-Geth.NOTICE","licenses/ethash.LICENSE"];

function check(condition) {
  if (!condition) throw Error("CLI package verification failed.");
}

// Strictly the six-member Unix ZIP32 layout used by the v1.0.4 CLI builds.
// The caller authenticates the archive separately. The executable's size and
// SHA-256 must come from trusted metadata outside the archive.
function extractCore(zip,platform,expected) {
  check(Buffer.isBuffer(zip) && zip.length >= 22 && zip.length <= maxArchive);
  check(platform === "win32" || platform === "linux");
  const {bytes,sha256} = expected || {};
  check(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= maxCore &&
    typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256));

  const names = [platform === "win32" ? "RasterChain.exe" : "RasterChain",...notices];
  const u16 = offset => zip.readUInt16LE(offset);
  const u32 = offset => zip.readUInt32LE(offset);
  const end = zip.length - 22;
  check(u32(end) === 0x06054b50 && u32(end+4) === 0 && u16(end+20) === 0);
  check(u16(end+8) === names.length && u16(end+10) === names.length);
  const directory = u32(end+16);
  check(directory + u32(end+12) === end);

  let central = directory, local = 0, compressed, checksum;
  for (const [i,name] of names.entries()) {
    // No encryption, descriptors, ZIP64, links, per-member comments or extra
    // fields. Require a single contiguous layout in both directory orders.
    check(central + 46 + name.length <= end && u32(central) === 0x02014b50);
    check(u16(central+4) === 0x0314 && u16(central+6) === 20 &&
      u16(central+8) === 0 && u16(central+10) === 8);
    check(u16(central+28) === name.length && u32(central+30) === 0 && u32(central+34) === 0);
    check((u16(central+40) & 0xf000) === 0x8000 && u32(central+42) === local);
    const filename = Buffer.from(name,"ascii");
    check(zip.subarray(central+46,central+46+name.length).equals(filename));
    check(local + 30 + name.length <= directory && u32(local) === 0x04034b50);
    // Identical version, flags, method, timestamp, CRC, sizes and lengths.
    check(zip.subarray(local+4,local+30).equals(zip.subarray(central+6,central+32)));
    check(zip.subarray(local+30,local+30+name.length).equals(filename));
    const start = local + 30 + name.length;
    const size = u32(central+20);
    const unpacked = u32(central+24);
    check(size > 0 && start + size <= directory && unpacked > 0 && unpacked <= maxCore);
    if (i === 0) {
      check(unpacked === bytes);
      compressed = zip.subarray(start,start+size);
      checksum = u32(central+16);
    }
    local = start + size;
    central += 46 + name.length;
  }
  check(local === directory && central === end);

  // Never unpack other entries or interpret an archive name as a disk path.
  let result;
  try { result = inflateRawSync(compressed,{maxOutputLength:bytes,info:true}); }
  catch { throw Error("CLI package verification failed."); }
  const core = result.buffer;
  check(result.engine.bytesWritten === compressed.length && core.length === bytes);
  check(crc32(core) === checksum && createHash("sha256").update(core).digest("hex") === sha256);
  return core;
}

module.exports = {extractCore};
