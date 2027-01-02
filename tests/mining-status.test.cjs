"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const {createRequire} = require("node:module");
const path = require("node:path");
const {test} = require("node:test");

const candidate = path.resolve(process.env.CANDIDATE || path.join(__dirname, ".."));
const {chromium} = createRequire(path.join(candidate, "build/browser/package.json"))("playwright");
const source = path.join(candidate, "app");
const origin = "https://rasterchain-mining.test";
const mime = {".html":"text/html", ".js":"text/javascript", ".css":"text/css", ".svg":"image/svg+xml", ".woff2":"font/woff2"};
const stopped = {state:"stopped", mode:"mine", height:null, health:null, logs:[], error:null};
const deviceId = "GPU-12345678-abcd-1234-abcd-123456789abc";
const metrics = ["total-rate", "mine-elapsed", "mine-head", "mine-peers"];

async function captureDirectory() {
  if (!process.env.CAPTURE_DIR) return null;
  const directory = path.resolve(process.env.CAPTURE_DIR);
  const root = await fs.realpath(candidate);
  const assertOutside = target => {
    const relative = path.relative(root, target);
    assert.ok(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative),
      "CAPTURE_DIR must be outside the Desktop source tree");
  };
  assertOutside(directory);
  await fs.mkdir(directory, {recursive:true});
  const resolved = await fs.realpath(directory);
  assertOutside(resolved);
  return resolved;
}

async function installFixture(context) {
  const blocked = [];
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== "GET") {
      blocked.push(url.origin);
      await route.abort();
      return;
    }
    const file = url.pathname.slice(1);
    if (file === "favicon.ico") return route.fulfill({status:204});
    const contentType = mime[path.extname(file)];
    if (!contentType || !/^[a-z0-9.-]+$/i.test(file)) return route.fulfill({status:404});
    await route.fulfill({path:path.join(source, file), contentType});
  });
  await context.addInitScript(initial => {
    let status = initial;
    let now = 1000;
    const calls = [];
    Object.defineProperty(performance, "now", {value:() => now});
    function forbidden(action) {
      calls.push(action);
      throw Error("Unexpected action in mining fixture.");
    }
    window.raster = {
      wallet: async () => ({exists:false, unlocked:false, accounts:[]}),
      status: async () => status,
      peer: async request => {
        window.lastPeer=request;
        if(request.action==="share") return "enode://"+"b".repeat(128)+"@15.235.162.235:30303?discport=0";
      },
      start: async () => forbidden("start"),
      stop: async () => forbidden("stop"),
      devices: async () => [
        {id:"GPU-12345678-abcd-1234-abcd-123456789abc",model:"NVIDIA GeForce RTX 3070",temperatureC:58,memoryMiB:8192},
        {id:"GPU-23456789-abcd-1234-abcd-123456789abc",model:"NVIDIA GeForce RTX 3060",temperatureC:53,memoryMiB:12288}
      ],
      lookup: async () => forbidden("lookup")
    };
    window.miningFixture = {
      calls,
      update(next, advance) { status = next; now += advance; }
    };
  }, stopped);
  return blocked;
}

function running({height = "80", peers = "2", target = null, phase, rate = null, elapsed = 12, devices = []} = {}) {
  const status = {...stopped, state:"running", height, health:{height, peers, target,
    state:peers === "0" ? "offline" : target !== null ? "syncing" : "connected"}};
  if (phase) status.mining = {phase, devices, hashesPerSecond:rate, elapsedSeconds:elapsed, cutoff:84};
  return status;
}

async function exercise(context, viewport, captures) {
  const blocked = await installFixture(context);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  const item = id => page.locator(`#${id}`);
  const setStatus = (status, advance = 0) => page.evaluate(async ({status, advance}) => {
    window.miningFixture.update(status, advance);
    await window.refresh();
  }, {status, advance});
  const stateIs = value => page.waitForFunction(value =>
    document.getElementById("miner-state")?.textContent.trim() === value, value, {timeout:5000});
  const capture = name => captures && page.screenshot({fullPage:true, animations:"disabled",
    path:path.join(captures, `mining-${viewport.width}x${viewport.height}-${name}.png`)});

  await page.goto(`${origin}/index.html`);
  await page.locator('[data-view="mining"]').click();
  assert.ok(await item("mine-incoming").isChecked());
  await page.evaluate(()=>localStorage.setItem("peer","enode://"+"1".repeat(128)+"@192.0.2.9:30303"));
  await page.reload();
  await page.locator('[data-view="node"]').click();
  await item("peers-tab").click();
  assert.equal(await item("official").isChecked(),false);
  assert.match(await item("peer-saved").textContent(),/192.0.2.9/);
  await page.locator("#peer-saved button").click();
  await page.locator("#peer-saved button").waitFor({state:"detached"});
  await item("official").check();
  await page.locator('[data-view="mining"]').click();
  await item("mine-incoming").uncheck();
  await page.reload();
  await page.locator('[data-view="node"]').click();
  assert.equal(await item("incoming").isChecked(),false);
  const bounds=selector=>page.locator(selector).boundingBox();
  const title=await bounds("#node h1"), tabs=await bounds(".node-tabs"), start=await bounds("#start");
  assert.ok(title.x+title.width<tabs.x && tabs.x+tabs.width<start.x && Math.abs(title.y+title.height/2-tabs.y-tabs.height/2)<2);
  assert.equal(await item("theme").getAttribute("aria-label"),"Theme");
  assert.ok((await bounds("#theme")).height<42);
  await capture("node-off");
  await item("incoming").check();
  await item("peers-tab").click();
  assert.ok(await item("official").isChecked());
  const address="enode://"+"1".repeat(128)+"@192.0.2.1:30303";
  await page.locator(".share-node summary").click();
  assert.ok(await item("copy-enode").isDisabled());
  assert.equal(await page.locator("#share-ip").count(),0);
  await capture("share");
  await item("official").uncheck();
  await item("peer").fill(address);
  await item("add-peer").click();
  await page.locator("#peer-saved button").waitFor();
  await page.reload();
  await page.locator('[data-view="node"]').click();
  await item("peers-tab").click();
  assert.equal(await item("official").isChecked(),false);
  await page.locator("#peer-saved button").click();
  await page.locator("#peer-saved button").waitFor({state:"detached"});
  await item("official").check();
  await setStatus({...running(),network:{listening:true,port:30303,selfKey:"b".repeat(128),peers:[{id:"a".repeat(64),address:"192.0.2.2:30303",inbound:true,source:"incoming",version:2,height:80,synced:true,connectedSeconds:91}]}});
  await page.locator(".share-node summary").click();
  await item("public-enode").waitFor();
  const ip=await bounds("#public-enode");
  assert.ok((await bounds("#copy-enode")).y-ip.y-ip.height>=12);
  await item("copy-enode").click();
  await page.waitForFunction(()=>window.lastPeer?.action==="copy");
  assert.equal(await page.evaluate(()=>window.lastPeer.value),await item("public-enode").textContent());
  await page.evaluate(()=>window.scrollTo(0,0));
  await capture("public-peer");
  const toggle=page.locator("#connected-peers summary");
  assert.equal(await item("peer-count").textContent(),"1");
  assert.ok(await item("peer-live").isHidden());
  const large={...running({peers:"128"}),network:{listening:true,port:30303,selfKey:"b".repeat(128),peers:Array.from({length:128},(_,i)=>({
    id:(i+1).toString(16).padStart(64,"0"),address:"192.0.2."+(i+1)+":30303",inbound:i%2===0,
    source:i%2?"discovered":"incoming",version:2,height:80,synced:true,connectedSeconds:91
  }))}};
  await setStatus(large);
  assert.equal(await item("peer-count").textContent(),"128");
  assert.ok(await item("peer-live").isHidden());
  await capture("peers-collapsed");
  await toggle.press("Enter");
  await item("peer-live").waitFor();
  assert.ok(await item("peer-live").evaluate(el=>el.scrollHeight>el.clientHeight && el.clientHeight<innerHeight*.45 && el.scrollWidth<=el.clientWidth));
  await capture("peers-expanded");
  await item("peer-live").evaluate(el=>el.scrollTop=el.scrollHeight);
  await setStatus(large);
  assert.ok(await item("peer-live").evaluate(el=>el.scrollTop>0));
  await toggle.press("Space");
  assert.ok(await item("peer-live").isHidden());
  await setStatus({...large,network:{...large.network,peers:large.network.peers.slice(0,1)}});
  await toggle.click();
  await capture("peers");
  await page.locator("#peer-live button").click();
  await page.waitForFunction(()=>window.lastPeer?.action==="disconnect");
  await item("overview-tab").click();
  assert.equal(await item("node-directions").textContent(),"1 / 0");
  assert.ok(await item("incoming").isDisabled());
  await setStatus(stopped);
  await page.locator('[data-view="mining"]').click();
  const cutoff=item("cutoff");
  await cutoff.fill("");
  await cutoff.pressSequentially("999");
  assert.equal(await cutoff.inputValue(),"84");
  assert.match(await item("cutoff-note").textContent(),/maximum/);
  await cutoff.press("ArrowUp");
  assert.equal(await cutoff.inputValue(),"84");
  await cutoff.fill("72");
  await cutoff.press("Tab");
  await cutoff.fill("1");
  await cutoff.press("Tab");
  assert.equal(await cutoff.inputValue(),"72");
  await cutoff.evaluate(field=>{
    const clipboardData=new DataTransfer();
    clipboardData.setData("text/plain","105");
    field.dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true}));
  });
  assert.equal(await cutoff.inputValue(),"84");
  const hero=await bounds("#mining .vault");
  assert.ok((await bounds(".mine-connection")).y-hero.y-hero.height>=14);
  await item("theme").selectOption("Light");
  await capture("spacing-light");
  await item("theme").selectOption("Dark");
  await capture("cutoff");
  await item("detect").click();
  await page.locator("#cards input").first().check();
  await page.locator("#cards input").last().check();
  await item("beneficiary").fill("0x"+"11".repeat(20));
  await setStatus(running({height:"40", peers:"0", target:"80", phase:"waiting"}));
  await stateIs("Waiting for peer");
  assert.match(await item("mine-peers").textContent(), /\b0\b/);
  assert.equal((await item("total-rate").textContent()).trim(), "—");

  const syncing = running({height:"40",target:"80",phase:"waiting",devices:[
    {id:deviceId, temperatureC:54,hashesPerSecond:null,state:"waiting"},
    {id:"GPU-23456789-abcd-1234-abcd-123456789abc",temperatureC:50,hashesPerSecond:null,state:"waiting"}
  ]});
  await setStatus(syncing);
  await stateIs("Synchronizing");
  await setStatus(syncing, 59000);
  await stateIs("Synchronizing");
  await setStatus(syncing, 1001);
  await stateIs("No sync progress");
  await capture("sync-stalled");
  await setStatus(running({height:"41", target:"80", phase:"waiting"}));
  await stateIs("Synchronizing");

  await setStatus(running({phase:"preparing", rate:1250}));
  await stateIs("Preparing GPUs");
  await setStatus(running());
  await stateIs("Checking miner");
  assert.equal((await item("total-rate").textContent()).trim(), "—");
  assert.equal((await item("mine-elapsed").textContent()).trim(), "—");
  await setStatus(running({phase:"mining", rate:0}));
  await stateIs("Checking miner");
  await setStatus(running({phase:"paused", rate:1250}));
  await stateIs("Paused");

  for (const [rate, expected] of [[950, /\b950(?:[.,]0+)?\s*H\/s/], [1500, /\b1[.,]50*\s*kH\/s/],
    [1500000, /\b1[.,]50*\s*MH\/s/], [1500000000, /\b1[.,]50*\s*GH\/s/],
    [1500000000000, /\b1[.,]50*\s*TH\/s/]]) {
    await setStatus(running({phase:"mining", rate}));
    await stateIs("Mining");
    assert.match(await item("total-rate").textContent(), expected);
  }

  await setStatus(running({phase:"mining", rate:1250000, elapsed:3723, devices:[
    {id:deviceId, temperatureC:67, hashesPerSecond:1250000, state:"mining"},
    {id:"GPU-23456789-abcd-1234-abcd-123456789abc", temperatureC:null, hashesPerSecond:null, state:"waiting"}
  ]}));
  await stateIs("Mining");
  assert.equal(await item("mining-live").isVisible(), true);
  assert.match(await item("live-gpus").textContent(), /67\s*°C/);
  assert.match(await item("live-gpus").textContent(), /MH\/s/);
  assert.match(await item("live-gpus").textContent(), /—/);
  assert.match(await item("mine-head").textContent(), /\b80\b/);
  assert.match(await item("mine-peers").textContent(), /\b2\b/);
  assert.notEqual((await item("mine-elapsed").textContent()).trim(), "—");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
  assert.match(await item("miner-detail").textContent(),/2 GPUs selected/);
  assert.match(await item("live-gpus").textContent(),/RTX 3070/);
  assert.equal(await item("mine-head").textContent(),"#80");
  await capture("active");
  await item("theme").selectOption("Light");
  await capture("active-light");

  await setStatus(stopped);
  assert.notEqual((await item("miner-state").textContent()).trim(), "Mining");
  for (const id of metrics) assert.match((await item(id).textContent()).trim(), /^(?:—)?$/);
  assert.doesNotMatch(await item("live-gpus").textContent(), /67|MH\/s|12345678/);
  assert.deepEqual(await page.evaluate(() => window.miningFixture.calls), []);
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
}

test("Mining states and metrics follow local telemetry without starting a client", async t => {
  const captures = await captureDirectory();
  const browser = await chromium.launch({headless:true, executablePath:"/usr/bin/chromium",
    args:["--disable-gpu", "--disable-background-networking"]});
  t.after(() => browser.close());
  for (const viewport of [{width:1200, height:820}, {width:880, height:620}]) {
    await t.test(`${viewport.width}×${viewport.height}`, async config => {
      const context = await browser.newContext({viewport, serviceWorkers:"block"});
      config.after(() => context.close());
      await exercise(context, viewport, captures);
    });
  }
});
