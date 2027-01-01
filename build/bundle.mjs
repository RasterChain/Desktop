import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync, readdirSync, writeFileSync} from "node:fs";
import {createRequire} from "node:module";
import {join} from "node:path";
import {createPackage, listPackage} from "@electron/asar";
import {flipFuses, getCurrentFuseWire, FuseVersion, FuseV1Options as Key, FuseState} from "@electron/fuses";
import {NtExecutable, NtExecutableResource, Data, Resource} from "resedit";

const requireBrowser = createRequire(new URL("./browser/package.json", import.meta.url));
const {chromium} = requireBrowser("playwright");
const [dir, platform, source] = process.argv.slice(2);
assert(["linux", "windows"].includes(platform));
const windows = platform === "windows";
const exe = join(dir, windows ? "RasterChain.exe" : "RasterChain");
const resources = join(dir, "resources");
const metadata = JSON.parse(readFileSync(join(source, "package.json")));
const appRoot = new URL("../app/package.json", import.meta.url);
const {build} = createRequire(appRoot)("esbuild");
const {fileURLToPath} = await import("node:url");
await build({
  entryPoints:[fileURLToPath(new URL("main.cjs",appRoot))],
  outfile:join(source,"main.cjs"), bundle:true, platform:"node", format:"cjs",
  target:"node22", external:["electron","./package.json"], sourcemap:false, minify:true
});
const appFiles = ["app.js", "index.html", "main.cjs", "manrope.woff2", "mark.svg", "package.json", "preload.cjs", "style.css", "wallet-logo.svg", "wallet.js", "waves.svg"];
assert.deepEqual(readdirSync(source).sort(), appFiles);
const archive = join(resources, "app.asar");
await createPackage(source, archive);
assert.deepEqual(listPackage(archive).map(name => name.replaceAll("\\", "/")).sort(),
  appFiles.map(name => "/" + name));

const logo = readFileSync(join(source, "mark.svg"));
assert.equal(createHash("sha256").update(logo).digest("hex"), "66ebaf9137e0da0f185c0095ffb5fc8c804ce553d7fb810699c4becf03c1604b");
const browser = await chromium.launch({headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ["--disable-gpu", "--disable-background-networking"]});
const icons = [];
try {
  const page = await browser.newPage();
  await page.setContent('<style>*{margin:0}img{display:block;width:100vw;height:100vh}</style><img alt="" src="data:image/svg+xml;base64,' + logo.toString("base64") + '">');
  await page.locator("img").evaluate(img => img.decode());
  for (const size of windows ? [16, 32, 48, 64, 128, 256] : [256]) {
    await page.setViewportSize({width: size, height: size});
    const png = await page.screenshot({omitBackground: true});
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    if (size === 256) writeFileSync(join(resources, "mark.png"), png);
    icons.push(new Data.RawIconItem(png, size, size, 32));
  }
} finally {
  await browser.close();
}

if (windows) {
  assert.match(metadata.version, /^\d+\.\d+\.\d+$/);
  const pe = NtExecutable.from(readFileSync(exe), {ignoreCert: true});
  const res = NtExecutableResource.from(pe);
  const groups = Resource.IconGroupEntry.fromEntries(res.entries);
  assert(groups.length);
  for (const group of groups) Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, icons);
  const versions = Resource.VersionInfo.fromEntries(res.entries);
  assert(versions.length);
  for (const version of versions) {
    for (const language of version.getAllLanguagesForStringValues()) {
      version.setStringValues(language, {FileDescription: metadata.description, ProductName: metadata.productName,
        OriginalFilename: "RasterChain.exe", InternalName: "RasterChain", CompanyName: "RasterChain"});
      version.setFileVersion(`${metadata.version}.0`, language.lang);
      version.setProductVersion(`${metadata.version}.0`, language.lang);
    }
    version.outputToResourceEntries(res.entries);
  }
  res.outputResource(pe);
  writeFileSync(exe, Buffer.from(pe.generate()));
}

const disabled = [Key.RunAsNode, Key.EnableNodeOptionsEnvironmentVariable,
  Key.EnableNodeCliInspectArguments, Key.GrantFileProtocolExtraPrivileges];
await flipFuses(exe, {version: FuseVersion.V1, [Key.OnlyLoadAppFromAsar]: true,
  ...Object.fromEntries(disabled.map(key => [key, false]))});
const flags = await getCurrentFuseWire(exe);
for (const key of disabled) assert.equal(flags[key], FuseState.DISABLE);
assert.equal(flags[Key.OnlyLoadAppFromAsar], FuseState.ENABLE);
