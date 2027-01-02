"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const {createRequire} = require("node:module");
const path = require("node:path");
const {test} = require("node:test");

const candidate = path.resolve(process.env.CANDIDATE || path.join(__dirname, ".."));
const {chromium} = createRequire(path.join(candidate, "build/browser/package.json"))("playwright");
const source = path.join(candidate, "app");
const origin = "https://rasterchain-explorer.test";
const mime = {".html":"text/html", ".js":"text/javascript", ".css":"text/css", ".svg":"image/svg+xml", ".woff2":"font/woff2"};
const stopped = {
  stopped: /Start the local node/,
  starting: /local node is starting/,
  stopping: /local node is stopping/,
  error: /local node is unavailable/
};
const fixtureErrors = {
  friendly: "Local node request failed. Check Node and try again.",
  filesystem: "ENOENT: no such file or directory, open 'C:\\private\\fixture.db'"
};

async function captureDirectory() {
  if (!process.env.CAPTURE_DIR) return null;
  const directory = path.resolve(process.env.CAPTURE_DIR);
  const root = await fs.realpath(candidate);
  function assertOutside(target) {
    const relative = path.relative(root, target);
    assert.ok(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative),
      "CAPTURE_DIR must be outside the Desktop source tree");
  }
  assertOutside(directory);
  await fs.mkdir(directory, {recursive: true});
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
    if (file === "favicon.ico") return route.fulfill({status: 204});
    const contentType = mime[path.extname(file)];
    if (!contentType || !/^[a-z0-9.-]+$/i.test(file)) return route.fulfill({status: 404});
    await route.fulfill({path: path.join(source, file), contentType});
  });
  await context.addInitScript(errors => {
    let state = "stopped";
    let rejectLookup = "";
    let rejectStatus = false;
    let releaseSlow;
    const calls = {lookups: [], openExplorer: 0, start: 0};
    const wrap = (method, message) => Error(`Error invoking remote method 'raster:${method}': Error: ${message}`);
    window.raster = {
      wallet: async () => ({exists: false, unlocked: false, accounts: []}),
      status: async () => {
        if (rejectStatus) throw wrap("status", errors.filesystem);
        const running = state === "running";
        return {state, mode: "node", height: running ? "42" : null, logs: [], error: null,
          health: running ? {state: "syncing", height: "42", peers: "2", target: "50"} : null};
      },
      lookup: async query => {
        calls.lookups.push(query);
        if (state !== "running") throw Error("Lookup attempted while the node was unavailable.");
        if (query === "99") return new Promise(resolve => { releaseSlow = resolve; });
        if (rejectLookup) {
          const code = rejectLookup;
          rejectLookup = "";
          throw wrap("lookup", errors[code]);
        }
        const rows = query === "42" ? [
          ...Array.from({length: 24}, (_, i) => ({label: `Field ${i + 1}`, value: `Value ${i + 1}`})),
          {label: "Next", value: "Inspect block 43", query: "43"}
        ] : [{label: "Block", value: query || "42"}];
        return {title: query ? `Block ${query}` : "Latest local blocks", rows};
      },
      openExplorer: async () => { calls.openExplorer++; },
      start: async () => { calls.start++; throw Error("Node start is forbidden in this fixture."); }
    };
    window.explorerFixture = {
      calls,
      setState(value) { state = value; },
      failLookup(code) { rejectLookup = code; },
      failStatus() { rejectStatus = true; },
      completeSlow() { releaseSlow({title: "Stale delayed result", rows: [{label: "Stale", value: "99"}]}); }
    };
  }, fixtureErrors);
  return blocked;
}

async function exercise(context, viewport, captures) {
  const blocked = await installFixture(context);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const runtimeErrors = [];
  page.on("pageerror", error => runtimeErrors.push(error.message));
  const byId = id => page.locator(`#${id}`);
  const click = id => byId(id).click();
  const panel = name => page.locator(`[data-view="${name}"]`);
  const textIs = (id, text) => page.waitForFunction(({id, text}) =>
    document.getElementById(id)?.textContent === text, {id, text}, {timeout: 5000});
  const setState = value => page.evaluate(async phase => {
    window.explorerFixture.setState(phase);
    await window.refresh();
  }, value);
  const getCalls = () => page.evaluate(() => window.explorerFixture.calls);
  const capture = name => captures && page.screenshot({fullPage: true, animations: "disabled",
    path: path.join(captures, `explorer-${viewport.width}x${viewport.height}-${name}.png`)});
  async function assertControls(disabled) {
    for (const id of ["query", "search", "recent"]) assert.equal(await byId(id).isDisabled(), disabled, id);
    assert.equal(await byId("public-explorer").isEnabled(), true);
  }

  await page.goto(`${origin}/index.html`);
  await panel("explorer").click();
  for (const [phase, help] of Object.entries(stopped)) {
    await setState(phase);
    await assertControls(true);
    assert.equal(await byId("explorer-offline").isVisible(), true);
    assert.match(await byId("explorer-help").textContent(), help);
    assert.equal(await byId("explorer-error").isHidden(), true);
    await byId("search-form").dispatchEvent("submit");
    assert.deepEqual((await getCalls()).lookups, []);
    if (phase === "stopped") {
      await capture("stopped");
      await click("public-explorer");
      assert.equal((await getCalls()).openExplorer, 1);
      await click("explorer-node");
      assert.equal(await panel("node").getAttribute("aria-current"), "page");
      assert.equal((await getCalls()).start, 0);
      await panel("explorer").click();
    }
  }

  await setState("running");
  await textIs("result-title", "Ready to search");
  await assertControls(false);
  assert.equal(await byId("explorer-offline").isHidden(), true);
  assert.deepEqual((await getCalls()).lookups, []);
  await capture("ready");

  await byId("query").fill("42");
  await click("search");
  await textIs("result-title", "Block 42");
  assert.equal(await byId("explorer-back").isVisible(), true);
  assert.equal(await byId("explorer-close").isVisible(), true);
  const detail = page.getByRole("button", {name: "Inspect block 43"});
  await detail.scrollIntoViewIfNeeded();
  const priorScroll = await page.evaluate(() => window.scrollY);
  assert.ok(priorScroll > 0);
  await detail.click();
  await textIs("result-title", "Block 43");
  await page.keyboard.press("Escape");
  await textIs("result-title", "Block 42");
  assert.equal(await byId("query").inputValue(), "42");
  assert.ok(Math.abs((await page.evaluate(() => window.scrollY)) - priorScroll) <= 2, "Back restores the previous scroll position");
  assert.deepEqual((await getCalls()).lookups, ["42", "43"]);

  await click("explorer-back");
  await textIs("result-title", "Latest local blocks");
  assert.equal(await byId("explorer-back").isHidden(), true);
  assert.deepEqual((await getCalls()).lookups, ["42", "43", ""]);

  await byId("query").fill("42");
  await click("search");
  await textIs("result-title", "Block 42");
  await click("explorer-close");
  await textIs("result-title", "Latest local blocks");
  assert.equal(await byId("query").inputValue(), "");
  assert.equal(await byId("explorer-close").isHidden(), true);
  assert.deepEqual((await getCalls()).lookups, ["42", "43", "", "42"]);

  await byId("query").fill("42");
  await click("search");
  await textIs("result-title", "Block 42");
  await byId("query").fill("41");
  await page.evaluate(() => window.explorerFixture.failLookup("friendly"));
  await click("search");
  await textIs("explorer-error", fixtureErrors.friendly);
  await textIs("result-title", "Block 42");
  assert.equal(await detail.isVisible(), true);
  assert.equal(await byId("query").inputValue(), "41");
  await click("search");
  await textIs("result-title", "Block 41");
  assert.equal(await byId("explorer-error").isHidden(), true);

  await page.evaluate(() => window.explorerFixture.failLookup("filesystem"));
  await click("search");
  await textIs("explorer-error", "Could not search the local node. Check Node and try again.");
  assert.doesNotMatch(await byId("explorer").innerText(), /ENOENT|fixture\.db|raster:lookup/);
  await assertControls(false);

  await byId("query").fill("99");
  await click("search");
  await textIs("search", "Searching…");
  await textIs("result-title", "Block 41");
  await setState("stopping");
  await assertControls(true);
  assert.equal(await byId("explorer-back").isHidden(), true);
  assert.equal(await byId("explorer-close").isHidden(), true);
  await panel("node").click();
  await textIs("height", "#42");
  await textIs("hint", "Stopping the local node and closing its database…");
  assert.equal(await page.locator("#node .stop").textContent(), "Stopping…");
  assert.equal(await page.locator("#node .stop").isDisabled(), true);
  await panel("explorer").click();
  await setState("stopped");
  await setState("running");
  await page.evaluate(() => window.explorerFixture.completeSlow());
  await textIs("result-title", "Ready to search");
  assert.equal(await byId("results").textContent(), "");
  await assertControls(false);
  await click("recent");
  await textIs("result-title", "Latest local blocks");
  assert.deepEqual((await getCalls()).lookups, ["42", "43", "", "42", "42", "41", "41", "41", "99", ""]);

  await page.evaluate(async () => {
    window.explorerFixture.failStatus();
    await window.refresh();
  });
  await textIs("notice", "Could not read the local node status. Try again.");
  await click("notice-dismiss");
  await page.evaluate(()=>window.refresh());
  assert.equal(await byId("notice").isHidden(),true);
  await assertControls(true);
  assert.equal((await getCalls()).start, 0);
  assert.deepEqual(runtimeErrors, []);
  assert.deepEqual(blocked, []);
}

test("Explorer respects local node readiness and sanitizes lookup errors", async t => {
  const captures = await captureDirectory();
  const browser = await chromium.launch({headless: true, executablePath: "/usr/bin/chromium",
    args: ["--disable-gpu", "--disable-background-networking"]});
  t.after(() => browser.close());
  for (const viewport of [{width: 880, height: 620}, {width: 1200, height: 820}]) {
    await t.test(`${viewport.width}×${viewport.height}`, async config => {
      const context = await browser.newContext({viewport, serviceWorkers: "block"});
      config.after(() => context.close());
      await exercise(context, viewport, captures);
    });
  }
});
