"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const {createRequire} = require("node:module");
const path = require("node:path");
const {test} = require("node:test");

const candidate = path.resolve(process.env.CANDIDATE || path.join(__dirname, ".."));
const {chromium} = createRequire(path.join(candidate, "build/browser/package.json"))("playwright");
const source = path.join(candidate, "app");
const origin = "https://rasterchain-cli-ui.test";
const mime = {".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2"};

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

async function fixturePage(context, cliSupported) {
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
  await context.addInitScript(supported => {
    let state = {phase: "current", current: "1.0.4", enabled: true, checkedAt: "2027-01-01T00:00:00.000Z"};
    let rejectCheck = false;
    const calls = {cli: [], desktop: [], start: 0, stop: 0};
    window.raster = {
      wallet: async () => ({exists: false, unlocked: false, accounts: []}),
      status: async () => ({state: "stopped", mode: "node", height: null, logs: [], error: null}),
      updates: async action => {
        calls.desktop.push(action);
        if (action !== "status") throw Error("Desktop update action was not expected.");
        return {phase: "current", current: "1.0.3", enabled: true};
      },
      start: async () => { calls.start++; throw Error("Client start was not expected."); },
      stop: async () => { calls.stop++; throw Error("Client stop was not expected."); }
    };
    if (supported) window.raster.cliUpdate = async action => {
      calls.cli.push(action);
      switch (action) {
        case "status": break;
        case "enable": state.enabled = true; break;
        case "disable": state.enabled = false; break;
        case "check":
          if (rejectCheck) throw Error("Error invoking remote method 'raster:cli-update': Error: EACCES opening /tmp/fixture-cli");
          state = {...state, phase: "downloading", version: "1.0.5", checkedAt: "2027-01-01T00:05:00.000Z"};
          break;
        default: throw Error("Unexpected managed CLI action.");
      }
      return {...state};
    };
    window.cliFixture = {
      calls,
      finish() { state = {...state, phase: "ready", message: "Verified CLI package downloaded."}; },
      incompatible() { state = {...state, phase: "incompatible", version: undefined, message: "This release requires a newer Desktop build."}; },
      failCheck() { rejectCheck = true; }
    };
  }, cliSupported);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(7000);
  await page.goto(`${origin}/index.html`);
  await page.locator('[data-view="updates"]').click();
  return {page, blocked, errors};
}

async function checkLayout(page) {
  const overflow = await page.locator("#cli-updates").evaluate(card => {
    const pageWidth = document.documentElement.clientWidth;
    const bounds = card.getBoundingClientRect();
    const fields = [...card.querySelectorAll("button, input, label, time, h2, p")];
    return fields.filter(field => {
      if (!field.getClientRects().length) return false;
      const item = field.getBoundingClientRect();
      return item.left < bounds.left - 1 || item.right > bounds.right + 1 || item.right > pageWidth + 1 ||
        field.scrollWidth > field.clientWidth + 1;
    }).map(field => field.id || field.tagName);
  });
  assert.deepEqual(overflow, [], "CLI controls stay within the panel and viewport");
}

async function exercise(context, viewport, captures) {
  const {page, blocked, errors} = await fixturePage(context, true);
  const item = id => page.locator(`#${id}`);
  const focusIs = id => page.evaluate(id => document.activeElement?.id === id, id);
  const textIs = (id, text) => page.waitForFunction(({id, text}) =>
    document.getElementById(id)?.textContent === text, {id, text}, {timeout: 7000});
  const calls = () => page.evaluate(() => window.cliFixture.calls);

  await textIs("cli-status", "Managed CLI is up to date");
  assert.equal(await item("cli-current").textContent(), "1.0.4");
  assert.equal(await item("cli-auto").isChecked(), true);
  assert.equal(await item("cli-checked").getAttribute("datetime"), "2027-01-01T00:00:00.000Z");
  await item("updates-auto").focus();
  await page.keyboard.press("Tab");
  assert.ok(await focusIs("cli-check"));
  await page.keyboard.press("Tab");
  assert.ok(await focusIs("cli-auto"));
  await page.keyboard.press("Space");
  await page.waitForFunction(() => !document.querySelector("#cli-auto:disabled") && window.cliFixture.calls.cli.includes("disable"));
  assert.equal(await item("cli-auto").isChecked(), false);
  await item("cli-auto").focus();
  await page.keyboard.press("Space");
  await page.waitForFunction(() => !document.querySelector("#cli-auto:disabled") && window.cliFixture.calls.cli.includes("enable"));
  assert.equal(await item("cli-auto").isChecked(), true);

  await item("cli-check").focus();
  await page.keyboard.press("Enter");
  await textIs("cli-status", "Downloading the CLI update… · 1.0.5");
  assert.equal(await item("cli-check").isDisabled(), true);
  assert.equal(await item("cli-auto").isDisabled(), true);

  await page.evaluate(() => window.cliFixture.finish());
  await textIs("cli-status", "Ready for the next node or miner start · 1.0.5");
  await textIs("cli-message", "Verified CLI package downloaded.");
  assert.equal(await item("cli-current").textContent(), "1.0.4");
  assert.equal(await item("cli-checked").getAttribute("datetime"), "2027-01-01T00:05:00.000Z");
  assert.equal(await item("cli-check").isEnabled(), true);
  assert.deepEqual(await item("cli-updates").getByRole("button").allTextContents(), ["Check for CLI updates"]);
  assert.match(await item("cli-help").textContent(), /its own CLI copy.*next time you start the node or miner.*continue uninterrupted/);
  for (const theme of ["Dark", "Cozy", "Ash", "Light"]) {
    await item("theme").selectOption(theme);
    await checkLayout(page);
  }
  if (captures) await page.screenshot({fullPage: true, animations: "disabled",
    path: path.join(captures, `cli-updates-${viewport.width}x${viewport.height}.png`)});

  await page.evaluate(() => window.cliFixture.incompatible());
  await textIs("cli-status", "No compatible CLI update");
  await textIs("cli-message", "This release requires a newer Desktop build.");
  await page.evaluate(() => window.cliFixture.failCheck());
  await item("cli-check").click();
  await textIs("cli-error", "Could not check for CLI updates.");
  assert.doesNotMatch(await item("cli-updates").innerText(), /EACCES|fixture-cli|raster:cli-update/);
  const seen = await calls();
  assert.deepEqual(seen.cli.filter(action => action !== "status"), ["disable", "enable", "check", "check"]);
  assert.deepEqual(seen.desktop.filter(action => action !== "status"), []);
  assert.equal(seen.start, 0);
  assert.equal(seen.stop, 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
}

test("Desktop Updates manages its CLI copy without interrupting the client", async t => {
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
  await t.test("card is hidden when the bridge lacks managed CLI updates", async config => {
    const context = await browser.newContext({viewport: {width: 1200, height: 820}, serviceWorkers: "block"});
    config.after(() => context.close());
    const {page, blocked, errors} = await fixturePage(context, false);
    assert.equal(await page.locator("#cli-updates").count(), 1);
    assert.equal(await page.locator("#cli-updates").isHidden(), true);
    assert.equal(await page.locator("#updates-auto").isVisible(), true);
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, []);
  });
});
