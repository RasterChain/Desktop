"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const {createRequire} = require("node:module");
const {test} = require("node:test");
const candidate = path.resolve(process.env.CANDIDATE || path.join(__dirname, ".."));
const {chromium} = createRequire(path.join(candidate, "build/browser/package.json"))("playwright");

const source = path.join(candidate, "app");
const origin = "https://rasterchain-ui.test";
const mime = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".svg": "image/svg+xml", ".woff2": "font/woff2"
};
const fixture = {
  phrase: [..."abcdefghijkl"].map(letter => `syntheticword${letter}`).join(" "),
  key: "0x" + "ab".repeat(32),
  challenge: [2, 6, 11],
  password: "renderer-fixture-password",
  first: "0x" + "11".repeat(20),
  second: "0x" + "22".repeat(20),
  recipient: "0x" + "33".repeat(20),
  amount: "0.125"
};

async function captureDirectory() {
  if (!process.env.CAPTURE_DIR) return null;
  const destination = path.resolve(process.env.CAPTURE_DIR);
  const candidate = await fs.realpath(path.dirname(source));
  function requireOutside(directory) {
    const relative = path.relative(candidate, directory);
    assert.ok(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative),
      "CAPTURE_DIR must be outside the Desktop source tree");
  }
  requireOutside(destination);
  await fs.mkdir(destination, {recursive: true});
  const resolved = await fs.realpath(destination);
  requireOutside(resolved);
  return resolved;
}

async function installFixture(context) {
  const blocked = [];
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    const file = url.pathname.slice(1);
    if (url.origin !== origin || route.request().method() !== "GET") {
      blocked.push(url.origin);
      await route.abort();
      return;
    }
    if (file === "favicon.ico") {
      await route.fulfill({status: 204});
      return;
    }
    const contentType = mime[path.extname(file)];
    if (!contentType || !/^[a-z0-9.-]+$/i.test(file)) {
      await route.fulfill({status: 404, body: "Asset unavailable"});
      return;
    }
    await route.fulfill({path: path.join(source, file), contentType});
  });
  await context.addInitScript(values => {
    let expireSetup;
    const schedule = window.setTimeout.bind(window);
    window.setTimeout = (callback,delay,...args)=>{
      if (delay===300000) expireSetup=callback;
      return schedule(callback,delay,...args);
    };
    let exists = false;
    let unlocked = false;
    let accounts = [];
    let index = 0;
    let onLock, pending = null, retryConfirmed = false;
    let delayBalance = false, finishBalance, failRead = false, finishRetry;
    const now = Date.now;
    let clockOffset = 0;
    Date.now = () => now() + clockOffset;
    const calls = [];
    const settings = {tray:false,startup:false,lockMinimize:true,lockBlur:false,timeout:5,
      trayAvailable:true,startupAvailable:true};
    let update = {phase: "current", current: "1.0.0", enabled: true, checkedAt: "2027-01-01T00:00:00.000Z"};
    const state = () => ({exists, unlocked, accounts: unlocked ? accounts : [], index, hd: true, pending, canRetry:Boolean(pending)});
    const status = {
      state: "running", mode: "node", height: "42", logs: [], error: null, phase: null,
      diagnostics: {recoveredFromUncleanExit: true, storageAvailable: true, events: [{type:"unclean-exit",at:"2027-01-01T00:00:00Z"}]},
      network:{listening:true,port:30303,peers:[{id:"1".repeat(64),address:"192.0.2.1:30303",inbound:false,version:2,source:"configured",height:50,synced:false,connectedSeconds:76},{id:"2".repeat(64),address:"192.0.2.2:30304",inbound:true,version:1,source:"incoming",height:49,synced:false,connectedSeconds:23}]},
      health: {state: "syncing", height: "42", peers: "2", target: "50",headHash:"0x"+"a".repeat(64),headTime:Math.floor(Date.now()/1000)-11}
    };
    function reject(action) {
      calls.push("forbidden:" + action);
      throw Error("Unexpected operation in the renderer fixture");
    }
    window.raster = {
      status: async () => status,
      sessions: async action=>({available:true,sessions:action==="clear"?[]:[
        {startedAt:"2027-01-01T13:00:00Z",endedAt:"2027-01-01T13:31:00Z",mode:"RasterPool",devices:1,cutoff:84,address:values.first,outcome:"stopped"},
        {startedAt:"2027-01-01T12:00:00Z",endedAt:null,mode:"Solo",devices:2,cutoff:80,address:values.second,outcome:"interrupted"}
      ]}),
      diagnostics: async () => status.diagnostics,
      settings: async (action,value) => {
        if (action==="lock") { unlocked=false; onLock(); }
        else if (["tray","startup","lockMinimize","lockBlur","timeout"].includes(action)) settings[action]=value;
        else if (action!=="status") return reject("settings:"+action);
        return {...settings};
      },
      updates: async action => {
        calls.push("updates:" + action);
        switch (action) {
          case "status": return {...update};
          case "disable": update.enabled = false; break;
          case "enable": update.enabled = true; break;
          case "check":
            update = {...update, phase: "ready", version: "1.0.1", checkedAt: "2027-01-01T00:05:00.000Z"};
            break;
          case "install":
            if (update.phase !== "ready") return reject("updates:install");
            update.message = "Installation canceled.";
            return {...update, canceled: true};
          case "releases": break;
          default: return reject("updates:" + action);
        }
        return {...update};
      },
      lookup: async query => query ? {title:"Block " + query,rows:[{label:"Hash",value:"0x"+"aa".repeat(32)}]} : {title:"Latest local blocks",rows:[{label:"At height",value:"#42",query:"42"}]},
      onLock: callback => { onLock = callback; },
      devices: async () => [],
      openExplorer: async () => reject("openExplorer"),
      start: async () => reject("start"),
      stop: async () => reject("stop"),
      wallet: async (action, input = {}) => {
        calls.push(action);
        switch (action) {
          case "state":
            if (failRead) throw Error("Wallet state unavailable.");
            return state();
          case "generate": return values.phrase;
          case "restore": {
            const kind = document.getElementById("w-restore-kind").value;
            const expected = {"12":values.phrase,"24":values.phrase+" "+values.phrase,key:values.key};
            if (exists || input.secret !== expected[kind] || input.password !== values.password) return reject(action);
            calls.push("restore:"+kind);
            exists = unlocked = true;
            accounts = [values.first];
            return state();
          }
          case "challenge": return values.challenge;
          case "copy":
            if (!unlocked) return reject(action);
            return;
          case "revealBackup": return values.phrase;
          case "discardReview": return true;
          case "create":
            if (exists || !Array.isArray(input.answers) || input.answers.length !== 3 ||
              Object.hasOwn(input, "phrase") || input.password !== values.password) return reject(action);
            if (!values.challenge.every((position, i) => input.answers[i] === values.phrase.split(" ")[position - 1])) {
              calls.push("wrong-challenge");
              throw Error("The requested words did not match. Check your backup and try again.");
            }
            exists = unlocked = true;
            accounts = [values.first];
            return state();
          case "lock":
            unlocked = false;
            return state();
          case "unlock":
            if (!exists || input.password !== values.password) return reject(action);
            unlocked = true;
            return state();
          case "add":
            if (!unlocked || accounts.length !== 1) return reject(action);
            accounts = [values.first, values.second];
            index = 1;
            return state();
          case "select":
            if (!unlocked || !accounts[input.index]) return reject(action);
            index = input.index;
            return state();
          case "balance": {
            if (!unlocked) return reject(action);
            const result = {address: accounts[index], balance: `${index + 1}.25 XRC`, height: "42"};
            if (delayBalance) await new Promise(resolve=>{finishBalance=resolve;});
            return result;
          }
          case "receipt":
            if (input.hash !== pending) return reject(action);
            if (!retryConfirmed) return {status:"pending"};
            pending = null;
            return {status:"confirmed", confirmations:"2"};
          case "retry":
            if (!pending || input.hash !== pending || input.password !== values.password) return reject(action);
            await new Promise(resolve=>{ finishRetry=resolve; });
            retryConfirmed = true;
            return {hash:pending};
          case "review":
            if (!unlocked || input.to !== values.recipient || input.amount !== values.amount) return reject(action);
            return {id: "fixture-review", chainId: "45780", from: accounts[index], to: input.to,
              amount: input.amount, fee: "0.00001", total: "0.12501", nonce: "3", expires:Date.now()+120000};
          default: return reject(action);
        }
      }
    };
    window.rendererFixture = {
      async activeMiner(running){
        status.mode=running?"mine":"node";
        if (running) document.getElementById("beneficiary").value=values.first;
        await window.refresh();
      },
      calls,
      expireSetup() { expireSetup(); },
      expireReview() { clockOffset += 121000; },
      delayBalance() { delayBalance=true; },
      finishBalance() { delayBalance=false; finishBalance(); },
      finishRetry() { finishRetry(); },
      failRead(value) {
        failRead=value;
        window.dispatchEvent(new CustomEvent("raster-view",{detail:"wallet"}));
      },
      portableUpdates() {
        update = {...update, phase: "manual", message: "Download this update from GitHub Releases."};
      },
      recover() { pending = "0x" + "77".repeat(32); },
      systemLock() {
        unlocked = false;
        calls.push("system-lock");
        onLock();
      }
    };
  }, fixture);
  return blocked;
}

async function checkLayout(page, viewport, open = false) {
  const result = await page.evaluate(isOpen => {
    const wallet = document.querySelector("#wallet");
    const width = document.documentElement.clientWidth;
    const visibility = element => element.getClientRects().length > 0;
    const fields = [...wallet.querySelectorAll("button, input, select, .wallet-address, .wallet-review dd")];
    const overflowing = fields.filter(visibility).filter(element => {
      const bounds = element.getBoundingClientRect();
      const card = element.closest(".card")?.getBoundingClientRect();
      return bounds.left < 0 || bounds.right > width + 1 || (card &&
        (bounds.left < card.left - 1 || bounds.right > card.right + 1));
    }).map(element => element.id || element.tagName);
    let placement;
    if (isOpen) {
      const receive = wallet.querySelector(".wallet-receive").getBoundingClientRect();
      const send = wallet.querySelector(".wallet-send").getBoundingClientRect();
      placement = receive.bottom <= send.top ? "stacked" : receive.right <= send.left ? "columns" : "overlap";
    }
    return {overflow: document.documentElement.scrollWidth - width, overflowing, placement};
  }, open);
  assert.ok(result.overflow <= 1, "Page overflows horizontally");
  assert.deepEqual(result.overflowing, [], "Wallet controls overflow their card or viewport");
  if (open) assert.equal(result.placement, viewport.width <= 980 ? "stacked" : "columns");
}

async function checkUpdatesLayout(page) {
  const layout = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const sidebar = document.querySelector("aside").getBoundingClientRect();
    const nav = document.querySelector("aside nav").getBoundingClientRect();
    const updates = document.querySelector('[data-view="updates"]').getBoundingClientRect();
    const settings = document.querySelector('[data-view="settings"]').getBoundingClientRect();
    const theme = document.querySelector(".theme").getBoundingClientRect();
    const panel = document.querySelector("#updates");
    const visible = element => element.getClientRects().length > 0;
    const controls = [...panel.querySelectorAll("button, label, input, dt, dd, h2, p")].filter(visible);
    const clipped = controls.filter(element => {
      const bounds = (element.closest(".updates-card,.utility-heading,.utility-hero") || panel).getBoundingClientRect();
      const item = element.getBoundingClientRect();
      return item.left < bounds.left || item.right > bounds.right + 1 || item.right > width + 1 ||
        item.top < bounds.top || item.bottom > bounds.bottom + 1 || element.scrollWidth > element.clientWidth + 1;
    }).map(element => element.id || element.tagName);
    const buttons = [...panel.querySelectorAll("button")].filter(visible).map(element => element.getBoundingClientRect());
    const actionsOverlap = buttons.some((a, i) => buttons.slice(i + 1).some(b =>
      a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top));
    return {clipped, actionsOverlap, horizontalOverflow: document.documentElement.scrollWidth - width,
      sidebarOrder: nav.bottom <= updates.top && updates.bottom <= settings.top && settings.bottom <= theme.top,
      sidebarFits: updates.left >= sidebar.left && updates.right <= sidebar.right && theme.bottom <= sidebar.bottom};
  });
  assert.equal(layout.sidebarOrder, true, "Updates and Settings belong between navigation and Appearance");
  assert.equal(layout.sidebarFits, true, "Updates and Appearance fit the sidebar");
  assert.ok(layout.horizontalOverflow <= 1, "Updates page overflows horizontally");
  assert.deepEqual(layout.clipped, [], "Updates controls and text stay inside the panel");
  assert.equal(layout.actionsOverlap, false, "Updates action buttons overlap");
}

async function updatesSmoke(page, viewport, captures) {
  const item = id => page.locator(`#${id}`);
  const focusIs = id => page.evaluate(id => document.activeElement?.id === id, id);
  const textIs = (id, text) => page.waitForFunction(({id, text}) =>
    document.getElementById(id)?.textContent === text, {id, text}, {timeout: 5000});
  const focusedAction = async (id, key) => {
    await item(id).focus();
    assert.equal(await focusIs(id), true);
    await page.keyboard.press(key);
  };
  const capture = name => captures && page.screenshot({fullPage: true, animations: "disabled",
    path: path.join(captures, `desktop-${viewport.width}x${viewport.height}-${name}.png`)});

  const nav = page.locator('[data-view="updates"]');
  await page.locator('[data-view="explorer"]').focus();
  await page.keyboard.press("Tab");
  assert.equal(await nav.evaluate(element => element === document.activeElement), true);
  await page.keyboard.press("Enter");
  await textIs("updates-state", "No newer release");
  assert.equal(await nav.getAttribute("aria-current"), "page");
  assert.equal(await item("updates-current").textContent(), "1.0.0");
  assert.equal(await item("updates-checked").getAttribute("datetime"), "2027-01-01T00:00:00.000Z");
  assert.equal(await item("updates-auto").isChecked(), true);
  assert.equal(await item("updates-install").isHidden(), true);
  await checkUpdatesLayout(page);

  await page.keyboard.press("Tab");
  assert.equal(await page.locator('[data-view="settings"]').evaluate(element => element === document.activeElement), true);
  await page.keyboard.press("Tab");
  assert.equal(await focusIs("theme"), true);
  for (const id of ["page-back","updates-releases","updates-check","updates-auto"]) {
    await page.keyboard.press("Tab");
    assert.equal(await focusIs(id),true,"Expected keyboard focus on "+id);
  }
  await page.keyboard.press("Space");
  await page.waitForFunction(() => !document.querySelector("#updates-auto:disabled") &&
    window.rendererFixture.calls.includes("updates:disable"));
  assert.equal(await item("updates-auto").isChecked(), false);
  await focusedAction("updates-auto", "Space");
  await page.waitForFunction(() => !document.querySelector("#updates-auto:disabled") &&
    window.rendererFixture.calls.includes("updates:enable"));
  assert.equal(await item("updates-auto").isChecked(), true);

  await focusedAction("updates-check", "Enter");
  await textIs("updates-state", "Update ready to install · 1.0.1");
  assert.equal(await item("updates-checked").getAttribute("datetime"), "2027-01-01T00:05:00.000Z");
  assert.equal(await item("updates-install").isEnabled(), true);
  assert.match(await item("updates-warning").textContent(), /closes Desktop and stops its node or miner/);
  assert.equal(await page.evaluate(() => window.rendererFixture.calls.includes("updates:install")), false);
  for (const theme of ["Light", "Cozy", "Ash", "Dark"]) {
    await item("theme").selectOption(theme);
    await checkUpdatesLayout(page);
  }
  await capture("updates-ready");

  const previousPage = page.url();
  await focusedAction("updates-install", "Enter");
  await textIs("updates-message", "Installation canceled.");
  await textIs("updates-state", "Update ready to install · 1.0.1");
  assert.equal(page.url(), previousPage);
  assert.equal(await item("updates-install").isEnabled(), true);
  assert.equal(await page.evaluate(() => window.rendererFixture.calls.filter(call => call === "updates:install").length), 1);

  await page.evaluate(() => window.rendererFixture.portableUpdates());
  await textIs("updates-state", "Manual installation · 1.0.1");
  assert.equal(await item("updates-install").isHidden(), true);
  assert.match(await item("updates-warning").textContent(), /Quit Desktop normally/);
  await focusedAction("updates-releases", "Enter");
  await page.waitForFunction(() => window.rendererFixture.calls.includes("updates:releases"));
  await checkUpdatesLayout(page);
  assert.equal(await item("updates-help").isHidden(),true);
  await capture("updates-manual");
}

async function walletSmoke(context, viewport, captures) {
  const blocked = await installFixture(context);
  const page = await context.newPage();
  const runtimeErrors = [];
  page.on("pageerror", error => runtimeErrors.push(error.message));
  page.setDefaultTimeout(5000);
  const item = id => page.locator(`#${id}`);
  const click = id => item(id).click();
  const fill = (id, value) => item(id).fill(value);
  const submit = id => page.locator(`#${id} button[type=submit]`).click();
  const shown = id => item(id).waitFor({state: "visible"});
  const hidden = id => item(id).waitFor({state: "hidden"});
  const textIs = (id, text) => page.waitForFunction(({id, text}) =>
    document.getElementById(id)?.textContent === text, {id, text}, {timeout: 5000});
  const capture = name => captures && page.screenshot({fullPage: true, animations: "disabled",
    path: path.join(captures, `wallet-${viewport.width}x${viewport.height}-${name}.png`)});
  const captureThemes = async (name, open=false) => {
    for (const theme of ["Light","Dark"]) {
      await item("theme").selectOption(theme);
      await checkLayout(page,viewport,open);
      await capture(name+"-"+theme.toLowerCase());
    }
  };
  const formReview = async () => {
    await fill("w-to", fixture.recipient);
    await fill("w-amount", fixture.amount);
    await submit("w-prepare");
    await shown("w-send");
  };

  await page.goto(`${origin}/index.html`);
  await shown("w-welcome");
  await page.evaluate(() => document.fonts.ready);
  await checkLayout(page, viewport);
  await capture("onboarding");
  await captureThemes("onboarding");

  const grid = page.locator("#w-restore-words input[data-secret]");
  const setKind = kind => item("w-restore-kind").selectOption(kind);
  const blankMasked = async fields => assert.ok(await fields.evaluateAll(inputs =>
    inputs.every(input => input.value === "" && input.type === "password")));
  const paste = text => grid.first().evaluate((field,value)=>{
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain",value);
    field.dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData}));
  },text);
  const blur = () => page.evaluate(()=>window.dispatchEvent(new Event("blur")));
  await click("w-restore-start");
  assert.equal(await grid.count(),12);
  await blankMasked(grid);
  assert.equal(await item("w-restore-secret").isDisabled(),true);
  await paste("incomplete test phrase");
  await blankMasked(grid);
  await paste(fixture.phrase);
  assert.deepEqual(await grid.evaluateAll(fields=>fields.map(input=>input.value)),fixture.phrase.split(" "));
  await click("w-restore-toggle");
  assert.equal(await page.locator("#w-restore-words input[type=text]").count(),12);
  assert.equal(await item("w-restore-toggle").getAttribute("aria-pressed"),"true");
  await blur();
  assert.equal(await page.locator("#w-restore-words input[type=password]").count(),12);
  assert.equal(await grid.first().inputValue(),fixture.phrase.split(" ")[0]);
  await fill("w-restore-pass",fixture.password);
  await click("w-restore-toggle");
  await setKind("24");
  assert.equal(await item("w-restore-pass").inputValue(),"");
  assert.equal(await item("w-restore-toggle").getAttribute("aria-pressed"),"false");
  assert.equal(await grid.count(),24);
  assert.deepEqual(await page.locator("#w-restore-words label span").allTextContents(),
    Array.from({length:24},(_,i)=>"Word "+(i+1)));
  await blankMasked(grid);
  await checkLayout(page,viewport);
  await capture("import-24");
  await paste(fixture.phrase);
  await blankMasked(grid);
  await setKind("key");
  assert.equal(await grid.count(),0);
  await shown("w-restore-secret");
  await fill("w-restore-secret",fixture.key);
  await click("w-restore-toggle");
  assert.equal(await item("w-restore-secret").getAttribute("type"),"text");
  await setKind("12");
  await blankMasked(item("w-restore-secret"));
  await blankMasked(grid);
  await paste(fixture.phrase);
  await click("w-restore-toggle");
  await click("w-setup-cancel");
  await shown("w-welcome");
  await blankMasked(grid);
  assert.equal(await item("w-restore-toggle").getAttribute("aria-pressed"),"false");

  for (const exit of ["systemLock","expireSetup","navigate","escape"]) {
    await click("w-restore-start");
    await paste(fixture.phrase);
    await click("w-restore-toggle");
    if (exit==="navigate") {
      await page.locator('[data-view="node"]').click();
      await page.locator('[data-view="wallet"]').click();
    } else if (exit==="escape") await page.keyboard.press("Escape");
    else await page.evaluate(name=>window.rendererFixture[name](),exit);
    await shown("w-welcome");
    await blankMasked(grid);
    assert.equal(await item("w-restore-toggle").getAttribute("aria-pressed"),"false");
  }

  for (const kind of ["12","24","key"]) {
    await click("w-restore-start");
    if (kind!=="12") await setKind(kind);
    if (kind==="key") await fill("w-restore-secret",fixture.key);
    else if (kind==="24") await paste(fixture.phrase+"\n"+fixture.phrase);
    else {
      for (const [i,word] of fixture.phrase.split(" ").entries()) await grid.nth(i).fill(word);
    }
    await click("w-restore-toggle");
    await fill("w-restore-pass",fixture.password);
    await fill("w-restore-repeat",fixture.password);
    await submit("w-restore");
    await shown("w-open");
    await blankMasked(grid);
    await blankMasked(item("w-restore-secret"));
    await blankMasked(item("w-restore-pass"));
    assert.equal(await item("w-restore-toggle").getAttribute("aria-pressed"),"false");
    const actions = await page.evaluate(()=>window.rendererFixture.calls);
    assert.ok(actions.includes("restore:"+kind));
    assert.deepEqual(actions.filter(action=>action.startsWith("forbidden:")),[]);
    await page.reload();
    await shown("w-welcome");
  }

  await click("w-generate");
  await shown("w-reveal");
  await hidden("w-setup-back");
  assert.deepEqual(await page.locator("#w-words li").allTextContents(), fixture.phrase.split(" "));
  await blur();
  await hidden("w-words");
  await hidden("w-continue");
  await shown("w-reveal-again");
  await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
  await hidden("w-words");
  await click("w-reveal-again");
  await shown("w-words");
  await page.locator('[data-view="node"]').click();
  await page.locator('[data-view="wallet"]').click();
  await shown("w-welcome");
  assert.equal(await item("w-words").textContent(),"");
  await click("w-generate");
  await shown("w-reveal");
  await click("w-continue");
  await shown("w-create");
  assert.equal(await item("w-words").textContent(), "");
  const wordFields = page.locator("#w-confirm-words input[type=password][data-secret]");
  await shown("w-setup-back");
  await wordFields.first().fill("syntheticwordb");
  await fill("w-create-pass",fixture.password);
  await click("w-setup-back");
  await shown("w-reveal-again");
  await hidden("w-setup-back");
  await hidden("w-words");
  await blankMasked(wordFields);
  await blankMasked(item("w-create-pass"));
  assert.equal(await item("w-words").textContent(),"");
  assert.equal(await page.evaluate(()=>window.rendererFixture.calls.includes("revealBackup")),false);
  await click("w-reveal-again");
  await shown("w-words");
  assert.deepEqual(await page.locator("#w-words li").allTextContents(),fixture.phrase.split(" "));
  await click("w-continue");
  await shown("w-create");
  await page.keyboard.press("Escape");
  await shown("w-reveal-again");
  await hidden("w-words");
  assert.equal(await item("w-words").textContent(),"");
  await click("w-setup-cancel");
  await shown("w-welcome");
  await click("w-generate");
  await click("w-continue");
  await shown("w-create");
  assert.equal(await wordFields.count(), 3);
  assert.deepEqual(await page.locator("#w-confirm-words label span").allTextContents(),
    fixture.challenge.map(position => `Word ${position}`));
  const wordValues = () => wordFields.evaluateAll(fields => fields.map(field => field.value));
  assert.deepEqual(await wordValues(), ["", "", ""]);
  const previousTheme = await item("theme").inputValue();
  await item("theme").selectOption("Light");
  await checkLayout(page, viewport);
  const wordBoxes = await wordFields.evaluateAll(fields => fields.map(field => {
    const {left, right, top} = field.getBoundingClientRect();
    return {left, right, top};
  }));
  assert.equal(wordBoxes.every((box, i) => Math.abs(box.top - wordBoxes[0].top) <= 1 &&
    (i === 0 || wordBoxes[i - 1].right <= box.left)), true, "Confirmation boxes fit in one row without overlap");
  await capture("backup-confirmation-light");
  await item("theme").selectOption(previousTheme);

  const expectedWords = fixture.challenge.map(position => fixture.phrase.split(" ")[position - 1]);
  for (const [i, word] of expectedWords.entries()) await wordFields.nth(i).fill(i === 1 ? "syntheticwrong" : word);
  await click("w-confirm-toggle");
  assert.equal(await page.locator("#w-confirm-words input[type=text]").count(),3);
  await click("w-confirm-toggle");
  assert.equal(await wordFields.count(),3);
  await click("w-confirm-toggle");
  await blur();
  assert.equal(await wordFields.count(),3);
  await click("w-confirm-toggle");
  await fill("w-create-pass", fixture.password);
  await fill("w-create-repeat", fixture.password);
  await submit("w-create");
  await textIs("w-error", "The requested words did not match. Check your backup and try again.");
  await wordFields.first().focus();
  await page.evaluate(()=>{
    const event=new KeyboardEvent("keydown",{key:"Escape",cancelable:true,bubbles:true});
    event.preventDefault();
    document.activeElement.dispatchEvent(event);
  });
  await shown("w-error");
  await capture("wallet-alert");
  await page.keyboard.press("Escape");
  await hidden("w-error");
  await hidden("w-error-dismiss");
  await capture("alert-dismissed");
  await shown("recovery");
  assert.equal(await wordFields.first().evaluate(field=>field===document.activeElement),true);
  assert.equal(await item("w-create").isVisible(), true);
  assert.equal(await item("w-confirm-toggle").getAttribute("aria-pressed"),"false");
  assert.deepEqual(await wordValues(), ["", "", ""]);
  assert.equal(await item("w-create-pass").inputValue(), "");
  assert.equal(await item("w-create-repeat").inputValue(), "");
  for (const [i, word] of expectedWords.entries()) await wordFields.nth(i).fill(word);
  await fill("w-create-pass", fixture.password);
  await fill("w-create-repeat", fixture.password);
  await submit("w-create");
  await shown("w-open");
  await textIs("w-address", fixture.first);
  await textIs("w-balance", "1.25");
  assert.equal(await item("w-create-pass").inputValue(), "");
  await click("w-visibility");
  assert.equal(await item("w-visibility").getAttribute("aria-pressed"),"true");
  await textIs("w-balance","••••••");
  await click("w-refresh");
  await textIs("w-balance","••••••");
  await click("w-visibility");
  assert.equal(await item("w-visibility").getAttribute("aria-pressed"),"false");
  await textIs("w-balance","1.25");

  await click("w-add");
  await textIs("w-address", fixture.second);
  await textIs("w-balance", "2.25");
  await item("w-accounts").selectOption("0");
  await textIs("w-address", fixture.first);
  await textIs("w-balance", "1.25");
  await page.evaluate(()=>window.rendererFixture.activeMiner(true));
  await item("w-accounts").selectOption("1");
  await textIs("w-address", fixture.second);
  await textIs("w-balance", "2.25");
  await click("w-mine");
  await shown("w-error");
  assert.match(await item("w-error").textContent(),/payout address is locked/);
  assert.equal(await item("beneficiary").inputValue(),fixture.first);
  await capture("dismissible-error");
  await click("w-error-dismiss");
  await hidden("w-error");
  assert.equal(await page.evaluate(()=>document.activeElement.id),"w-mine");
  await click("w-mine");
  await shown("w-error");
  await page.keyboard.press("Escape");
  await hidden("w-error");
  await shown("w-open");
  await click("w-copy");
  await textIs("w-message","Address copied.");
  await click("w-message-dismiss");
  await hidden("w-message");
  assert.equal(await page.evaluate(()=>document.activeElement.id),"w-copy");
  await click("w-copy");
  await shown("w-message");
  await page.keyboard.press("Escape");
  await hidden("w-message");
  await shown("w-open");
  await page.evaluate(()=>window.rendererFixture.activeMiner(false));
  await click("w-refresh");
  await hidden("w-error");
  await checkLayout(page, viewport, true);
  await capture("unlocked");
  await captureThemes("unlocked",true);

  const unlock = async () => {
    await fill("w-unlock-pass",fixture.password);
    await submit("w-unlock");
    await shown("w-open");
    await textIs("w-balance","2.25");
  };
  await page.evaluate(()=>window.rendererFixture.delayBalance());
  await click("w-refresh");
  assert.equal(await item("w-refresh").isDisabled(),true);
  assert.equal(await item("w-lock").isEnabled(),true);
  await click("w-lock");
  await shown("w-locked");
  await hidden("w-open");
  assert.equal(await item("w-visibility").isDisabled(),true);
  await page.evaluate(()=>window.rendererFixture.finishBalance());
  await page.waitForFunction(()=>!document.querySelector("#w-unlock-pass").disabled);
  await textIs("w-balance","—");
  await textIs("w-address","");
  await unlock();
  await page.evaluate(()=>window.rendererFixture.failRead(true));
  await hidden("w-open");
  await textIs("w-address","");
  await textIs("w-balance","—");
  await shown("w-error");
  await click("w-error-dismiss");
  await hidden("w-error");
  await page.evaluate(()=>window.rendererFixture.failRead(true));
  await textIs("w-status","Unavailable");
  await hidden("w-error");
  await hidden("w-open");
  await page.evaluate(()=>window.rendererFixture.failRead(false));
  await shown("w-locked");
  await page.evaluate(()=>window.rendererFixture.failRead(true));
  await shown("w-error");
  await page.keyboard.press("Escape");
  await hidden("w-error");
  await hidden("w-open");
  await page.evaluate(()=>window.rendererFixture.failRead(false));
  await shown("w-locked");
  await unlock();

  await formReview();
  assert.match(await item("w-expires").textContent(),/Review expires in (2:00|1:5\d)/);
  const review = await page.locator("#w-review > div").evaluateAll(rows =>
    Object.fromEntries(rows.map(row => [row.querySelector("dt").textContent, row.querySelector("dd").textContent])));
  assert.deepEqual(review, {
    From: fixture.second, Recipient: fixture.recipient, Amount: `${fixture.amount} XRC`,
    "Maximum fee": "0.00001 XRC", "Maximum total": "0.12501 XRC", Nonce: "3",
    Network: "RasterChain Mainnet · 45780"
  });
  await checkLayout(page, viewport, true);
  await capture("review");
  await captureThemes("review",true);
  const discarded = ()=>page.evaluate(()=>window.rendererFixture.calls.filter(name=>name==="discardReview").length);
  for (const back of ["button","escape"]) {
    const count=await discarded();
    await fill("w-send-pass",fixture.password);
    if (back==="button") await click("w-send-back");
    else await page.keyboard.press("Escape");
    await shown("w-prepare");
    await blankMasked(item("w-send-pass"));
    assert.equal(await item("w-to").inputValue(),fixture.recipient);
    assert.equal(await item("w-amount").inputValue(),fixture.amount);
    assert.equal(await item("w-expires").textContent(),"");
    assert.equal(await item("w-review").textContent(),"");
    assert.equal(await discarded(),count+1);
    await submit("w-prepare");
    await shown("w-send");
  }
  await click("w-review-close");
  await shown("w-prepare");
  assert.equal(await item("w-to").inputValue(),"");
  assert.equal(await item("w-amount").inputValue(),"");
  await formReview();
  await click("w-send-cancel");
  await shown("w-prepare");
  assert.equal(await item("w-review").textContent(), "");
  assert.equal(await item("w-to").inputValue(), "");

  await formReview();
  await fill("w-send-pass",fixture.password);
  const beforeExpiry=await discarded();
  await page.evaluate(()=>window.rendererFixture.expireReview());
  await shown("w-prepare");
  await hidden("w-send");
  await textIs("w-error","Transfer review expired. Check the details and review again.");
  assert.equal(await item("w-to").inputValue(),fixture.recipient);
  assert.equal(await item("w-amount").inputValue(),fixture.amount);
  assert.equal(await item("w-send-pass").inputValue(),"");
  assert.equal(await discarded(),beforeExpiry+1);

  await formReview();
  await fill("w-send-pass", fixture.password);
  await page.evaluate(() => window.rendererFixture.systemLock());
  await shown("w-locked");
  await hidden("w-open");
  assert.equal(await item("w-send-pass").inputValue(), "");
  assert.equal(await item("w-review").textContent(), "");
  assert.equal(await item("w-address").textContent(), "");
  await checkLayout(page, viewport);
  await capture("locked");
  await captureThemes("locked");

  await page.evaluate(() => window.rendererFixture.recover());
  await fill("w-unlock-pass", fixture.password);
  await submit("w-unlock");
  await shown("w-open");
  await textIs("w-address", fixture.second);
  await shown("w-retry");
  assert.ok(await item("w-pending").evaluate(el=>el.getBoundingClientRect().bottom<=document.querySelector("#w-open .columns").getBoundingClientRect().top));
  await captureThemes("pending",true);
  await click("w-copy");
  await shown("w-message");
  await click("w-message-dismiss");
  await hidden("w-message");
  await shown("w-retry");
  await hidden("w-status-close");
  await item("w-status-close").evaluate(button=>button.click());
  await shown("w-pending");
  assert.equal(await page.locator("#w-prepare button[type=submit]").isDisabled(),true);
  await fill("w-retry-pass",fixture.password);
  await submit("w-retry");
  await page.waitForFunction(()=>window.rendererFixture.calls.includes("retry"));
  await page.keyboard.press("Escape");
  await shown("w-pending");
  await hidden("w-status-close");
  assert.equal(await item("w-receipt-refresh").isDisabled(),true);
  await page.evaluate(()=>window.rendererFixture.finishRetry());
  await click("w-receipt-refresh");
  await hidden("w-retry");
  await textIs("w-receipt","Included · 2 confirmations");
  await textIs("w-balance","—");
  assert.equal(await item("w-retry-pass").inputValue(),"");
  assert.equal(await page.locator("#w-prepare button[type=submit]").isEnabled(),true);
  await click("w-status-close");
  await hidden("w-pending");
  assert.equal(await item("w-hash").textContent(),"");
  await click("w-lock");
  await shown("w-locked");
  assert.equal(await item("w-unlock-pass").inputValue(), "");
  await shown("recovery");
  const tab = view => page.locator('[data-view="'+view+'"]').click();
  await tab("node");
  await textIs("hint", "Synchronizing · Peers 2 · Estimated target #50");
  assert.equal(await item("incoming").isChecked(),true);
  assert.ok(await item("incoming").isDisabled());
  assert.ok(await item("mine-incoming").isDisabled());
  await textIs("node-gap","8");
  assert.equal((await page.locator("body").innerText()).match(/Mainnet/g)?.length,1);
  assert.ok(await page.locator("header .network-name").evaluate(el=>{
    const rect=el.getBoundingClientRect(), header=el.parentElement.getBoundingClientRect();
    const status=document.getElementById("status").getBoundingClientRect();
    return el.textContent==="Mainnet" && getComputedStyle(el).borderRightWidth==="1px" &&
      rect.left>header.left+header.width/2 && rect.right<status.left && Math.abs(status.right-header.right)<=1 &&
      Math.abs(rect.top+rect.height/2-status.top-status.height/2)<=1;
  }));
  assert.equal(await item("page-back").evaluate(el=>getComputedStyle(el).borderRightWidth),"0px");
  await capture("node");
  assert.equal(await page.locator('[data-view="peers"]').count(),0);
  await item("overview-tab").press("ArrowRight");
  await shown("peers");
  assert.equal(await page.locator('[data-view="node"]').getAttribute("aria-current"),"page");
  await captureThemes("peers");
  await tab("settings");
  await shown("settings-timeout");
  await page.waitForFunction(()=>!document.querySelector("#settings-timeout").disabled);
  assert.equal(await item("settings-timeout").inputValue(),"5");
  assert.equal(await item("settings-tray").isChecked(),false);
  assert.equal(await item("settings-startup").isChecked(),false);
  await item("settings-timeout").selectOption("2");
  await item("settings-lock-blur").check();
  await tab("wallet");
  await tab("settings");
  await page.waitForFunction(()=>document.querySelector("#settings-timeout").value==="2");
  assert.ok(await item("settings-lock-blur").isChecked());
  await capture("settings");
  await tab("explorer");
  await textIs("result-title", "Latest local blocks");
  await page.locator("#results button").click();
  await textIs("result-title", "Block 42");
  await checkLayout(page, viewport);
  await capture("explorer");
  await tab("logs");
  if (await item("history").isHidden()) await page.locator("#logs summary").click();
  await shown("history");
  assert.match(await item("history").textContent(),/unclean exit/);
  await tab("mining");
  await shown("detect");
  const [modeWidth,cutoffWidth]=await Promise.all(["mode","cutoff"].map(id=>item(id).evaluate(e=>e.clientWidth)));
  assert.ok(modeWidth>110 && Math.abs(modeWidth-cutoffWidth)<=2,"Reward mode is readable and aligned with the cutoff");
  await page.locator("#sessions summary").first().waitFor();
  assert.equal(await page.locator("#sessions details").count(),2);
  await page.locator("#sessions summary").first().click();
  assert.equal(await page.locator("#sessions code").first().textContent(),fixture.first);
  await capture("sessions");
  await click("clear-sessions");
  await textIs("sessions","No mining sessions recorded on this device.");
  await click("page-back");
  assert.equal(await page.locator('[data-view="logs"]').getAttribute("aria-current"),"page");
  await tab("mining");
  assert.equal(await item("mode").inputValue(),"pool");
  await item("mode").selectOption("solo");
  assert.equal(await item("report-mining").isChecked(),false);
  assert.match(await item("report-details").textContent(),/explorer\.rasterchain\.org/);
  await item("report-mining").check();
  assert.equal(await item("report-mining").isChecked(),true);
  const previousCalls = await page.evaluate(() => window.rendererFixture.calls);
  await page.reload();
  await click("recovery-dismiss");
  await hidden("recovery");
  await tab("mining");
  assert.equal(await item("mode").inputValue(),"solo");
  assert.equal(await item("report-mining").isChecked(),false);
  await item("mode").selectOption("pool");
  await checkLayout(page, viewport);
  await updatesSmoke(page, viewport, captures);
  await hidden("recovery");
  const calls = previousCalls.concat(await page.evaluate(() => window.rendererFixture.calls));
  assert.equal(calls.includes("send"), false);
  assert.deepEqual(calls.filter(action => ["challenge", "revealBackup", "create", "wrong-challenge"].includes(action)),
    ["challenge", "revealBackup", "challenge", "challenge", "create", "wrong-challenge", "create"]);
  assert.equal(calls.filter(action=>action==="retry").length,1);
  assert.deepEqual(calls.filter(action => action.startsWith("forbidden:")), []);
  assert.deepEqual(runtimeErrors, []);
  assert.deepEqual(blocked, []);
}

test("Desktop wallet, Settings and Updates use inert IPC at minimum, standard and wide sizes", async t => {
  const captures = await captureDirectory();
  const browser = await chromium.launch({headless: true, executablePath: "/usr/bin/chromium",
    args: ["--disable-gpu", "--disable-background-networking"]});
  t.after(() => browser.close());
  for (const viewport of [{width: 880, height: 620}, {width: 1200, height: 820}, {width: 2560, height: 1336}]) {
    await t.test(`${viewport.width}×${viewport.height}`, async config => {
      const context = await browser.newContext({viewport, serviceWorkers: "block"});
      config.after(() => context.close());
      await walletSmoke(context, viewport, captures);
    });
  }
});
