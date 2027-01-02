"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const {createRequire} = require("node:module");
const path = require("node:path");
const {test} = require("node:test");

const root = path.resolve(process.env.CANDIDATE || path.join(__dirname, ".."));
const {chromium} = createRequire(path.join(root, "build/browser/package.json"))("playwright");
const origin = "https://rasterchain-closing.test";
const mime = {html:"text/html", js:"text/javascript", css:"text/css", svg:"image/svg+xml", woff2:"font/woff2"};

async function exercise(context, viewport, theme, captures) {
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    const file = url.pathname.slice(1);
    const type = mime[path.extname(file).slice(1)];
    if (url.origin !== origin || !type || !/^[a-z0-9.-]+$/i.test(file)) return route.abort();
    return route.fulfill({path:path.join(root, "app", file), contentType:type});
  });
  await context.addInitScript(() => {
    let closing, finishStop;
    const counts = {status:0, wallet:0};
    let status = {state:"running", mode:"node", height:"42", logs:[], error:null};
    window.raster = {
      status: async () => { counts.status++; return status; },
      wallet: async () => { counts.wallet++; return {exists:true,unlocked:false,accounts:[]}; },
      onClosing: callback => { closing = callback; },
      stop: async () => new Promise(resolve => {
        finishStop = resolve;
        closing({title:"Stopping safely", rows:[{label:"Local node",state:"pending"}]});
      })
    };
    window.closingFixture = {
      counts,
      emit: payload => closing(payload),
      finish() {
        status = {...status,state:"stopped",height:null};
        closing({finished:true});
        finishStop(status);
      }
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const item = id => page.locator(`#${id}`);
  await page.goto(`${origin}/index.html`);
  await item("theme").selectOption(theme);
  await page.locator('[data-view="node"]').click();
  await page.locator("#node .stop").click();
  await page.getByRole("dialog", {name:"Stopping safely"}).waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Alt+ArrowLeft");
  assert.equal(await item("closing-view").isVisible(), true);
  assert.equal(await page.locator('[data-view="node"]').getAttribute("aria-current"), "page");
  await page.evaluate(() => window.closingFixture.finish());
  await item("closing-view").waitFor({state:"hidden"});
  await item("start").waitFor({state:"visible"});
  assert.equal(await page.locator("main").evaluate(main => main.inert), false);

  await page.locator('[data-view="wallet"]').click();
  await item("w-unlock-pass").fill("synthetic-password-only");
  await page.evaluate(() => window.closingFixture.emit({title:"Closing safely", slow:true, rows:[
    {label:"Wallet", state:"done", detail:"Wallet locked."}, {label:"Local node", state:"pending"},
    {label:"Update check", state:"error"}
  ], error:"The update check could not finish."}));
  await page.getByRole("dialog", {name:"Closing safely"}).waitFor();
  assert.equal(await item("w-unlock-pass").inputValue(), "");
  assert.equal(await page.locator("main").evaluate(main => main.inert), true);
  assert.equal(await page.locator("aside").evaluate(aside => aside.inert), true);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => document.activeElement.id), "closing-view");
  assert.match(await item("closing-help").textContent(), /taking longer/);
  assert.match(await item("closing-steps").textContent(), /WalletDone.*Local nodePending.*Update checkError/s);
  assert.equal(await item("closing-error").textContent(), "The update check could not finish.");
  const before = await page.evaluate(() => ({...window.closingFixture.counts}));
  await page.evaluate(() => window.refresh());
  assert.deepEqual(await page.evaluate(() => window.closingFixture.counts), before);
  const box = await item("closing-view").boundingBox();
  assert.deepEqual([box.width, box.height], [viewport.width, viewport.height]);
  if (captures) await page.screenshot({path:path.join(captures, `closing-${theme.toLowerCase()}-${viewport.width}x${viewport.height}.png`)});
  assert.deepEqual(errors, []);
}

test("Closing view blocks interaction and resumes after plain Stop", async t => {
  const captures = process.env.CAPTURE_DIR && path.resolve(process.env.CAPTURE_DIR);
  if (captures) await fs.mkdir(captures, {recursive:true});
  const browser = await chromium.launch({executablePath:"/usr/bin/chromium", args:["--disable-gpu", "--disable-background-networking"]});
  t.after(() => browser.close());
  for (const viewport of [{width:880,height:620}, {width:1200,height:820}]) {
    for (const theme of ["Light","Dark"]) await t.test(`${theme} ${viewport.width}×${viewport.height}`, async ctx => {
      const context = await browser.newContext({viewport,serviceWorkers:"block"});
      ctx.after(() => context.close());
      await exercise(context, viewport, theme, captures);
    });
  }
});
