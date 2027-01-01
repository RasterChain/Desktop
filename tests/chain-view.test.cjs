"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const {createChainView} = require("../app/chain-view.cjs");
const genesis = "0xa985b5600739efbcbf66ae28f0d80a99be407e1610acc463a15b3b3a9af2d5fb";
const hash = "0x" + "a".repeat(64);
const tx = "0x" + "b".repeat(64);
const owner = "0x" + "4".repeat(40);

// Read-only canned responses. No process, keys, chain or network are created.
function fixture(overrides = {}) {
  const origin = {number: "0x0", hash: genesis, transactions: [], timestamp: "0x0", parentHash: "0x" + "0".repeat(64)};
  const head = {number: "0x1", hash, transactions: [tx], parentHash: genesis,
    timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16)};
  const inclusion = {blockHash: hash, blockNumber: "0x1", transactionIndex: "0x0"};
  const methods = {
    eth_chainId: () => "0xb2d4",
    eth_getBlockByNumber: n => n === "0x0" ? origin : ["0x1", "latest"].includes(n) ? head : null,
    eth_getBlockByHash: h => h === hash ? head : null,
    eth_getBalance: () => "0xde0b6b3a7640001",
    eth_getTransactionByHash: h => h === tx ? {...inclusion, hash: tx, from: owner, to: null, value: "0x0"} : null,
    eth_getTransactionReceipt: () => ({...inclusion, transactionHash: tx, status: "0x1",
      gasUsed: "0x5208", effectiveGasPrice: "0x3b9aca00"}),
    net_peerCount: () => "0x2",
    eth_syncing: () => false,
    ...overrides
  };
  const calls = [];
  const view = createChainView(async (method, params) => {
    calls.push([method, ...params]);
    return methods[method](...params);
  });
  return {view, calls, head, methods};
}

test("health distinguishes connectivity, stale heads, syncing and unavailable diagnostics", async () => {
  const {view, head, methods} = fixture();
  assert.deepEqual(await view.health(), {state: "connected", height: "1", peers: "2", target: null});
  methods.eth_syncing = () => ({highestBlock: "0xab"});
  assert.deepEqual(await view.health(), {state: "syncing", height: "1", peers: "2", target: "171"});
  methods.net_peerCount = () => "0x0";
  assert.equal((await view.health()).state, "offline");
  delete methods.net_peerCount;
  delete methods.eth_syncing;
  assert.deepEqual(await view.health(), {state: "unknown", height: "1", peers: null, target: null});
  head.timestamp = "0x1";
  assert.equal((await view.health()).state, "stale");
});

test("rejects other chain identities, ignores raw RPC errors, validates before lookup", async () => {
  const {view, calls} = fixture({eth_chainId: () => "0x1"});
  for (const value of ["sendRawTransaction", "0x00", "-1", "9223372036854775808", " ".repeat(97), {}]) {
    await assert.rejects(view.lookup(value), /Enter a block/);
  }
  assert.deepEqual(calls, []);
  await assert.rejects(view.lookup(owner), /mainnet/);
  assert.equal(calls.some(([method]) => method === "eth_getBalance"), false);
  await assert.rejects(fixture({eth_getBlockByNumber: () => ({number: "0x0", hash})}).view.health(), /mainnet/);
  await assert.rejects(fixture({eth_chainId: () => { throw Error("private"); }}).view.lookup(), /^Error: Local node request failed/);
});

test("browse recent, by height and by hash with bounded drill-down", async () => {
  const {view, head} = fixture();
  assert.deepEqual((await view.lookup()).rows.map(r => r.query), [hash, genesis]);
  assert.deepEqual(await view.lookup("1"), await view.lookup(hash));
  assert.equal((await view.lookup("0")).title, "Block #0");
  await assert.rejects(view.lookup("2"), /unavailable/);
  head.transactions = Array(80).fill(tx);
  assert.equal((await view.lookup(hash)).rows.filter(r => r.query === tx).length, 32);
  head.transactions = Array(4097).fill(tx);
  await assert.rejects(view.lookup("1"), /Invalid data/);
});

test("balance pins local height, preserves wei and rejects a changed branch", async () => {
  const {view, calls, methods, head} = fixture();
  assert.equal((await view.lookup(owner)).rows[1].value, "1.000000000000000001 XRC");
  assert.ok(calls.some(([method, account, height]) => method === "eth_getBalance" && account === owner && height === "0x1"));
  methods.eth_getBalance = () => { head.hash = tx; return "0x0"; };
  await assert.rejects(view.lookup(owner), /chain changed/);
});

test("transaction requires canonical inclusion and a matching receipt", async () => {
  const {view, methods, head} = fixture();
  const result = await view.lookup(tx);
  assert.equal(result.rows.find(r => r.label === "Fee").value, "0.000021 XRC");
  assert.equal(result.rows.find(r => r.label === "Confirmations (reversible)").value, "1");
  const receipt = methods.eth_getTransactionReceipt();
  methods.eth_getTransactionReceipt = () => ({...receipt, status: "0x0"});
  assert.equal((await view.lookup(tx)).rows[1].value, "Reverted");
  methods.eth_getTransactionReceipt = () => ({...receipt, transactionIndex: "0x1"});
  await assert.rejects(view.lookup(tx), /chain changed/);
  methods.eth_getTransactionReceipt = () => receipt;
  head.transactions = [];
  await assert.rejects(view.lookup(tx), /chain changed/);
});
