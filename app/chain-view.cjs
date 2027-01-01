"use strict";

const {getAddress, formatEther} = require("ethers");
const genesis = "0xa985b5600739efbcbf66ae28f0d80a99be407e1610acc463a15b3b3a9af2d5fb";
const invalid = "Invalid data from the local RasterChain node.";
const changed = "The local chain changed. Refresh this result.";
const maxHeight = 0x7fffffffffffffffn;
const hashPattern = /^0x[0-9a-fA-F]{64}$/;
const addressPattern = /^0x[0-9a-fA-F]{40}$/;

function requireData(ok, message = invalid) {
  if (!ok) throw new Error(message);
}

function quantity(value, limit) {
  requireData(typeof value === "string" && /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(value));
  const result = BigInt(value);
  requireData(limit === undefined || result <= limit);
  return result;
}

function digest(value) {
  requireData(typeof value === "string" && hashPattern.test(value));
  return value.toLowerCase();
}

function address(value) {
  requireData(typeof value === "string" && addressPattern.test(value));
  try { return getAddress(value); }
  catch { throw new Error("Check the address and its capitalization."); }
}

const tag = n => "0x" + n.toString(16);
const row = (label, value) => ({label, value: String(value)});
const link = (label, value, query = value) => ({...row(label, value), query: String(query)});
const asTime = b => new Date(Number(b.seconds) * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");

function block(raw) {
  const height = quantity(raw?.number, maxHeight);
  const hash = digest(raw.hash);
  requireData((height === 0n) === (hash === genesis), "Unexpected RasterChain genesis.");
  requireData(Array.isArray(raw.transactions) && raw.transactions.length <= 4096);
  return {height, hash, seconds: quantity(raw.timestamp, 8640000000000n),
    parent: digest(raw.parentHash), transactions: raw.transactions.map(digest)};
}

// The transport is owned by the active child process. Do not fall back to a
// public endpoint or expose user-specified methods or parameters over IPC.
function createChainView(rpc) {
  async function read(method, ...params) {
    try { return await rpc(method, params); }
    catch { throw new Error("Local node request failed. Check Node and try again."); }
  }

  async function identify() {
    const [chain, origin] = await Promise.all([
      read("eth_chainId"), read("eth_getBlockByNumber", "0x0", false)
    ]);
    requireData(quantity(chain) === 45780n && quantity(origin?.number) === 0n && digest(origin.hash) === genesis,
      "Expected RasterChain mainnet 45780 and its genesis block.");
  }

  async function at(height) {
    const raw = await read("eth_getBlockByNumber", height === undefined ? "latest" : tag(height), false);
    requireData(raw !== null, "Block unavailable on this node. Check the local height.");
    const b = block(raw);
    requireData(height === undefined || b.height === height);
    return b;
  }

  async function recheck(b) {
    requireData((await at(b.height)).hash === b.hash, changed);
  }

  async function health() {
    await identify();
    // Older bundled nodes may lack either diagnostic. Never infer a peer
    // count or a synchronized network from a responsive local RPC alone.
    const [head, counts, sync] = await Promise.all([
      at(), read("net_peerCount").catch(() => null), read("eth_syncing").catch(() => null)
    ]);
    const peers = counts === null ? null : quantity(counts, maxHeight).toString();
    const target = sync === null || sync === false ? null : quantity(sync?.highestBlock, maxHeight).toString();
    const age = BigInt(Math.floor(Date.now() / 1000)) - head.seconds;
    // Display hint only. This never controls mining, signing or consensus.
    const state = peers === "0" ? "offline" : target !== null ? "syncing" :
      age > 90n ? "stale" : age < -15n || peers === null || sync === null ? "unknown" : "connected";
    return {height: head.height.toString(), peers, target, state};
  }

  async function recent() {
    const head = await at();
    let current = head;
    const rows = [];
    for (;;) {
      rows.push(link("Block #" + current.height,
        asTime(current) + " · " + current.transactions.length + " tx", current.hash));
      if (current.height === 0n || rows.length === 6) break;
      const parent = await at(current.height - 1n);
      requireData(parent.hash === current.parent, changed);
      current = parent;
    }
    await recheck(head);
    return {title: "Latest local blocks", rows};
  }

  function detail(b) {
    const rows = [row("Hash", b.hash), row("Time", asTime(b))];
    if (b.height) rows.push(link("Parent", b.parent));
    rows.push(row("Transactions", b.transactions.length));
    for (const [i, hash] of b.transactions.slice(0, 32).entries()) rows.push(link("Transaction " + (i + 1), hash));
    if (b.transactions.length > 32) rows.push(row("Showing", "First 32 transactions. Search by hash for others."));
    return {title: "Block #" + b.height, rows};
  }

  async function account(owner) {
    const head = await at();
    const balance = quantity(await read("eth_getBalance", owner, tag(head.height)));
    await recheck(head);
    return {title: "Local account", rows: [row("Address", owner), row("Balance", formatEther(balance) + " XRC"),
      link("At block", "#" + head.height, head.hash)]};
  }

  async function transaction(hash) {
    const tx = await read("eth_getTransactionByHash", hash);
    requireData(tx !== null, "No matching block or included transaction on this node. Check synchronization.");
    requireData(digest(tx?.hash) === hash);
    const height = quantity(tx.blockNumber, maxHeight);
    const index = quantity(tx.transactionIndex, 4095n);
    // Pin the local head before reading inclusion so a reorg between those
    // reads cannot combine the old transaction with a new branch's count.
    const head = await at();
    const [receipt, inclusion] = await Promise.all([read("eth_getTransactionReceipt", hash), at(height)]);
    requireData(height > 0n && head.height >= height && digest(tx.blockHash) === inclusion.hash &&
      inclusion.transactions[Number(index)] === hash && receipt !== null &&
      digest(receipt.transactionHash) === hash && digest(receipt.blockHash) === inclusion.hash &&
      quantity(receipt.blockNumber) === height && quantity(receipt.transactionIndex) === index, changed);
    requireData(["0x0", "0x1"].includes(receipt.status));
    await recheck(head);
    return {title: "Local transaction", rows: [
      row("Hash", hash), row("Execution", receipt.status === "0x1" ? "Succeeded" : "Reverted"),
      link("Block", "#" + height, inclusion.hash), row("Confirmations (reversible)", head.height - height + 1n),
      link("From", address(tx.from)), tx.to === null ? row("To", "Contract creation") : link("To", address(tx.to)),
      row("Requested value", formatEther(quantity(tx.value)) + " XRC"),
      row("Fee", formatEther(quantity(receipt.gasUsed) * quantity(receipt.effectiveGasPrice)) + " XRC")
    ]};
  }

  async function lookup(input = "") {
    const help = "Enter a block height, block hash, transaction hash or 0x address.";
    requireData(typeof input === "string" && input.length <= 96, help);
    const query = input.trim();
    const height = /^(0|[1-9][0-9]{0,18})$/.test(query) ? BigInt(query) : null;
    const owner = addressPattern.test(query) ? address(query) : null;
    requireData(!query || owner || hashPattern.test(query) || (height !== null && height <= maxHeight), help);
    await identify();
    if (!query) return recent();
    if (owner) return account(owner);
    if (height !== null) return detail(await at(height));
    const hash = digest(query);
    const raw = await read("eth_getBlockByHash", hash, false);
    if (raw === null) return transaction(hash);
    const result = block(raw);
    requireData(result.hash === hash);
    await recheck(result);
    return detail(result);
  }

  return Object.freeze({health, lookup});
}

module.exports = {createChainView};
