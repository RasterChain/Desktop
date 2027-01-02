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
    eth_getTransactionCount: () => "0x2",
    eth_getCode: () => "0x",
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
  const headDetails = {headHash: hash, headTime: Number(head.timestamp)};
  assert.deepEqual(await view.health(), {state: "connected", height: "1", peers: "2", target: null, ...headDetails});
  methods.eth_syncing = () => ({highestBlock: "0xab"});
  assert.deepEqual(await view.health(), {state: "syncing", height: "1", peers: "2", target: "171", ...headDetails});
  methods.net_peerCount = () => "0x0";
  assert.equal((await view.health()).state, "offline");
  delete methods.net_peerCount;
  delete methods.eth_syncing;
  assert.deepEqual(await view.health(), {state: "unknown", height: "1", peers: null, target: null, ...headDetails});
  head.timestamp = "0x1";
  const stale = await view.health();
  assert.equal(stale.state, "stale");
  assert.equal(stale.headTime, 1);
});

const local = {listening: true, port: 30303, selfKey:"d".repeat(128), selfId: "c".repeat(64)};
const outbound = {id: "b".repeat(64), address: "192.0.2.1:30303", inbound: false,
  version: 2, height: 15000, synced: true, source: "configured", connectedSeconds: 36};
const incoming = {id: "d".repeat(64), address: "[2001:db8::1]:32768", inbound: true,
  version: 1, height: 14000, synced: false, source: "incoming", connectedSeconds: 12};

test("peer status verifies the chain before reading and returns only validated fields", async () => {
  const {view, calls} = fixture({
    xrc_peerStatus: () => ({...local, peers: [{...outbound, extra: "ignored"}, incoming], extra: "ignored"})
  });
  assert.deepEqual(await view.peerStatus(), {...local, peers: [outbound, incoming]});
  assert.deepEqual(calls, [["eth_chainId"], ["eth_getBlockByNumber", "0x0", false], ["xrc_peerStatus"]]);
  const otherChain = fixture({eth_chainId: () => "0x1"});
  await assert.rejects(otherChain.view.peerStatus(), /mainnet/);
  assert.equal(otherChain.calls.some(([method]) => method === "xrc_peerStatus"), false);
  const disabled = {...local, listening: false, port: 0, peers: []};
  assert.deepEqual(await fixture({xrc_peerStatus: () => disabled}).view.peerStatus(), disabled);
  await assert.rejects(fixture().view.peerStatus(), /Local node request failed/);
});

test("peer status rejects malformed or oversized snapshots", async () => {
  const invalid = [
    {...local, selfKey:"bad", peers: []},
    {...local, port: 0, peers: []},
    {...local, selfId: local.selfId.toUpperCase(), peers: []},
    {...local, peers: [outbound, outbound]},
    {...local, peers: Array(129).fill(outbound)},
    ...[
      {id: local.selfId},
      {address: "peer.example:30303"},
      {address: "192.0.2.1:65536"},
      {address: "192.0.2.1:30303\n"},
      {address: "[not-ip]:32768"},
      {inbound: "false"},
      {version: 3},
      {height: Number.MAX_SAFE_INTEGER + 1},
      {synced: "false"},
      {source: "unknown"},
      {connectedSeconds: -1}
    ].map(override => ({...local, peers: [{...outbound, ...override}]}))
  ];
  for (const sample of invalid) {
    await assert.rejects(fixture({xrc_peerStatus: () => sample}).view.peerStatus(), /Invalid data/);
  }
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
  const next = (await view.lookup(hash)).rows.find(r=>r.value==="Next page").query;
  assert.equal(next,hash+":tx:2");
  assert.equal((await view.lookup(next)).rows.filter(r=>r.query===tx).length,32);
  assert.equal((await view.lookup(hash+":tx:3")).rows.filter(r=>r.query===tx).length,16);
  await assert.rejects(view.lookup(hash+":tx:4"),/Page unavailable/);
  head.transactions = Array(4097).fill(tx);
  await assert.rejects(view.lookup("1"), /Invalid data/);
});

test("block fields reflect the local header, including the mode byte but no inferred proof counts", async ()=>{
  const {view,head} = fixture();
  Object.assign(head,{miner:owner,extraData:"0x01"+"ab".repeat(31),gasUsed:"0x5208",gasLimit:"0x2faf080",
    baseFeePerGas:"0x3b9aca00",size:"0x500",stateRoot:hash,transactionsRoot:tx,receiptsRoot:hash,
    nonce:"0x0000000000000001",difficulty:"0x5",totalDifficulty:"0x6"});
  const {rows}=await view.lookup("1");
  const get=label=>rows.find(r=>r.label===label);
  assert.equal(get("Miner").query,owner);
  assert.equal(get("Mining mode").value,"RasterPool");
  assert.match(get("Work").value,/unavailable/);
  assert.equal(get("Gas limit").value,"50000000");
  assert.equal(get("Base fee burned").value,"0.000021 XRC");
  assert.equal(get("Size (bytes)").value,"1280");
  assert.equal(get("Transactions root").value,tx);
  assert.equal(get("Confirmations (reversible)").value,"1");
  head.extraData="0x00"+"ab".repeat(31);
  assert.equal((await view.lookup(hash)).rows.find(r=>r.label==="Mining mode").value,"Solo");
  head.extraData="0x02"+"ab".repeat(31);
  await assert.rejects(view.lookup(hash),/Invalid data/);
});

test("account state includes nonce, bytecode and bounded direct activity without remote history",async ()=>{
  const {view,methods,calls,head}=fixture();
  const {rows}=await view.lookup(owner);
  assert.equal(rows.find(r=>r.label==="Nonce").value,"2");
  assert.match(rows.find(r=>r.label==="Account type").value,/No deployed code/);
  assert.ok(rows.some(r=>r.query===tx && r.label.startsWith("From account")));
  assert.ok(calls.some(([method,a,n])=>method==="eth_getCode" && a===owner && n==="0x1"));
  methods.eth_getCode=()=>"0x"+"00".repeat(256)+"fe";
  head.transactions=Array.from({length:42},(_,i)=>"0x"+(i+1).toString(16).padStart(64,"0"));
  methods.eth_getTransactionByHash=h=>({hash:h,from:owner,to:null,blockHash:hash,blockNumber:"0x1",
    transactionIndex:"0x"+head.transactions.indexOf(h).toString(16)});
  calls.length=0;
  const contract=await view.lookup(owner);
  assert.equal(calls.filter(([name])=>name==="eth_getTransactionByHash").length,16);
  assert.equal(contract.rows.filter(r=>r.label.startsWith("From account")).length,16);
  assert.match(contract.rows.find(r=>r.label==="Account type").value,/Contract/);
  const more=contract.rows.find(r=>r.value==="Next bytes").query;
  assert.ok((await view.lookup(more)).rows.some(r=>r.value==="0xfe"));
  methods.eth_getCode=()=>"0x123";
  await assert.rejects(view.lookup(owner),/Invalid data/);
});

test("contract creation, gas, transaction input and logs are linked and paginated",async ()=>{
  const {view,methods}=fixture();
  const transaction=methods.eth_getTransactionByHash(tx);
  const receipt=methods.eth_getTransactionReceipt();
  const data="0x"+"11".repeat(256)+"aa";
  methods.eth_getTransactionByHash=()=>({...transaction,nonce:"0x2",gas:"0xffff",input:data,type:"0x2",
    maxFeePerGas:"0x3b9aca00",maxPriorityFeePerGas:"0x0",chainId:"0xb2d4"});
  const logs=Array.from({length:9},(_,i)=>({address:owner,topics:[tx],data:i===8?data:"0x",
    transactionHash:tx,blockHash:hash,logIndex:"0x"+i}));
  methods.eth_getTransactionReceipt=()=>({...receipt,contractAddress:owner,logs});
  const {rows}=await view.lookup(tx);
  assert.equal(rows.find(r=>r.label==="Created contract").query,owner);
  assert.equal(rows.find(r=>r.label==="Nonce").value,"2");
  assert.equal(rows.find(r=>r.label==="Gas limit").value,"65535");
  assert.equal(rows.find(r=>r.label==="Receipt logs").value,"9");
  const input=await view.lookup(rows.find(r=>r.value==="Next bytes").query);
  assert.ok(input.rows.some(r=>r.value==="0xaa"));
  const next=await view.lookup(rows.find(r=>r.value==="Next page").query);
  assert.ok(next.rows.some(r=>r.label==="Log 9 · emitter" && r.query===owner));
  const bytes=await view.lookup(next.rows.find(r=>r.query===tx+":log9:2").query);
  assert.ok(bytes.rows.some(r=>r.value==="0xaa"));
  await assert.rejects(view.lookup(tx+":log10:2"),/Page unavailable/);
  logs[0].transactionHash=hash;
  await assert.rejects(view.lookup(tx),/chain changed/);
});

test("only recognized local pagination queries reach the node",async ()=>{
  const {view,calls}=fixture();
  for (const input of [tx+":tx:0",owner+":tx:2",tx+":logs:-1",tx+":logs:1:2",tx+":log0:1",
    tx+":send:1",owner+":code:10000"]) await assert.rejects(view.lookup(input),/Enter a block/);
  assert.deepEqual(calls,[]);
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
