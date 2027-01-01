"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {openDiagnostics} = require("../app/diagnostics.cjs");

function profile(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rasterchain-diagnostics-"));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  return directory;
}

test("an interrupted session produces a warning and preserves lifecycle events", t => {
  const directory = profile(t);
  const first = openDiagnostics(directory);
  assert.equal(first.snapshot().recoveredFromUncleanExit, false);
  assert.equal(first.record("node-start"), true);

  const recovered = openDiagnostics(directory);
  assert.equal(recovered.snapshot().recoveredFromUncleanExit, true);
  assert.deepEqual(recovered.snapshot().events.map(event => event.type), [
    "desktop-start", "node-start", "unclean-exit", "desktop-start"
  ]);
  assert.equal(recovered.record("node-stop"), true);
  assert.equal(recovered.close(), true);
  assert.equal(recovered.close(), true);
  assert.equal(recovered.record("miner-start"), false);

  const clean = openDiagnostics(directory);
  assert.equal(clean.snapshot().recoveredFromUncleanExit, false);
  assert.deepEqual(clean.snapshot().events.slice(-3).map(event => event.type), [
    "node-stop", "desktop-stop", "desktop-start"
  ]);
  clean.close();
});

test("history retains only recent allowlisted event types and timestamps", t => {
  const directory = profile(t);
  const filename = path.join(directory, "desktop-diagnostics-v1.json");
  const at = "2027-01-01T12:00:00.000Z";
  const sample = "discard this raw diagnostic input";
  const events = [
    ...Array.from({length: 64}, () => ({type: "node-start", at})),
    {type: "miner-error", at, detail: sample},
    {type: sample, at},
    {type: "node-stop", at: sample}
  ];
  fs.writeFileSync(filename, JSON.stringify({dirty: false, events}));
  const diagnostics = openDiagnostics(directory);
  assert.equal(diagnostics.record(sample), false);
  assert.equal(diagnostics.record({type: "desktop-error", detail: sample}), false);
  assert.equal(diagnostics.record("desktop-error", sample), true);
  assert.equal(diagnostics.record("node-error"), true);
  assert.equal(diagnostics.close(), true);

  const state = diagnostics.snapshot();
  assert.equal(state.events.length, 64);
  assert.deepEqual(state.events.slice(-5).map(event => event.type), [
    "miner-error", "desktop-start", "desktop-error", "node-error", "desktop-stop"
  ]);
  assert.deepEqual(state.events.at(-5), {type: "miner-error", at});
  state.events.at(-1).type = sample;
  assert.equal(diagnostics.snapshot().events.at(-1).type, "desktop-stop");
  const stored = fs.readFileSync(filename, "utf8");
  assert.equal(stored.includes(sample), false);
  assert.ok(Buffer.byteLength(stored) < 8192);
});

test("an oversized or malformed file does not prevent startup", t => {
  const directory = profile(t);
  const filename = path.join(directory, "desktop-diagnostics-v1.json");
  for (const input of ["{", "x".repeat(8193)]) {
    fs.writeFileSync(filename, input);
    const diagnostics = openDiagnostics(directory);
    assert.equal(diagnostics.snapshot().storageAvailable, true);
    assert.deepEqual(diagnostics.snapshot().events.map(event => event.type), ["desktop-start"]);
    diagnostics.close();
  }
});

test("unavailable storage leaves bounded in-memory events and can recover on close", t => {
  const directory = path.join(profile(t), "blocked");
  fs.writeFileSync(directory, "filesystem fixture");
  const diagnostics = openDiagnostics(directory);
  assert.equal(diagnostics.snapshot().storageAvailable, false);
  assert.equal(diagnostics.record("node-error"), false);
  assert.equal(diagnostics.close(), false);
  fs.unlinkSync(directory);
  assert.equal(diagnostics.close(), true);
  assert.deepEqual(diagnostics.snapshot().events.map(event => event.type), [
    "desktop-start", "node-error", "desktop-stop"
  ]);
});
