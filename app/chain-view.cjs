"use strict";

const {getAddress, formatEther} = require("ethers");
const {isIP} = require("node:net");
const genesis = "0xa985b5600739efbcbf66ae28f0d80a99be407e1610acc463a15b3b3a9af2d5fb";
const invalid = "Invalid data from the local RasterChain node.";
const changed = "The local chain changed. Refresh this result.";
const maxHeight = 0x7fffffffffffffffn;
const hashPattern = /^0x[0-9a-fA-F]{64}$/;
const addressPattern = /^0x[0-9a-fA-F]{40}$/;
const peerSources = new Set(["configured", "discovered", "incoming"]);

const peerID = value => typeof value === "string" && value.length === 64 && /^[0-9a-f]+$/.test(value);
const unsignedNumber = value => Number.isSafeInteger(value) && value >= 0;

function peerAddress(value) {
  if (typeof value !== "string" || value.length > 64) return false;
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([\d.]+)):([1-9]\d{0,4})$/.exec(value);
  return match !== null && match[0] === value && Number(match[3]) <= 65535 &&
    (match[1] ? isIP(match[1]) === 6 : isIP(match[2]) === 4);
}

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
const xrc = value => formatEther(value) + " XRC";
const missingPage = "Page unavailable. Refresh this result.";

function bytes(value, max = 256 * 1024) {
  requireData(typeof value === "string" && value.length <= 2 + 2 * max &&
    value.length % 2 === 0 && /^0x[0-9a-fA-F]*$/.test(value));
  return (value.length - 2) / 2;
}

// Only small, navigable slices cross the renderer boundary. Links use the
// block hash rather than its height so pagination never silently switches forks.
function pageRows(rows, label, prefix, page, total, size, append) {
  const first = (page - 1) * size;
  requireData(first < total || (page === 1 && !total),missingPage);
  const end = Math.min(total,first + size);
  if (total > size) rows.push(row(label,(first+1) + "–" + end + " of " + total));
  if (page > 1) rows.push(link(label,"Previous page",prefix + (page - 1)));
  for (let i = first; i < end; i++) append(i);
  if (end < total) rows.push(link(label,"Next page",prefix + (page + 1)));
}

function showBytes(rows, label, key, data, page) {
  const length = bytes(data);
  const size = 256;
  const start = (page - 1) * size;
  requireData(start < length || (page === 1 && length === 0),missingPage);
  const end = Math.min(start + size,length);
  rows.push(row(label,length + " bytes"));
  if (!length) return;
  if (page > 1) rows.push(link(label,"Previous bytes",key + (page - 1)));
  rows.push(row("Bytes " + start + "–" + (end - 1),"0x" + data.slice(2 + start * 2,2 + end * 2)));
  if (end < length) rows.push(link(label,"Next bytes",key + (page + 1)));
}

function addQuantities(rows, data, fields) {
  for (const [key,label] of Object.entries(fields)) {
    if (data[key] != null) rows.push(row(label,quantity(data[key])));
  }
}

function addLocation(rows,b,head) {
  requireData(head.height >= b.height,changed);
  rows.push(row("Chain","Canonical on local node at #" + head.height),
    row("Confirmations (reversible)",head.height - b.height + 1n),row("Time",asTime(b)));
}

function block(raw) {
  const height = quantity(raw?.number, maxHeight);
  const hash = digest(raw.hash);
  requireData((height === 0n) === (hash === genesis), "Unexpected RasterChain genesis.");
  requireData(Array.isArray(raw.transactions) && raw.transactions.length <= 4096);
  return {raw, height, hash, seconds: quantity(raw.timestamp, 8640000000000n),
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
    return {height: head.height.toString(), headHash: head.hash, headTime: Number(head.seconds), peers, target, state};
  }

  async function peerStatus() {
    await identify();
    const result = await read("xrc_peerStatus");
    requireData(typeof result?.listening === "boolean" && unsignedNumber(result.port) &&
      result.port <= 65535 && (!result.listening || result.port > 0) && peerID(result.selfId) &&
      Array.isArray(result.peers) && result.peers.length <= 128);
    const ids = new Set([result.selfId]);
    const peers = result.peers.map(peer => {
      requireData(peer && peerID(peer.id) && !ids.has(peer.id) && peerAddress(peer.address) &&
        typeof peer.inbound === "boolean" && (peer.version === 1 || peer.version === 2) &&
        unsignedNumber(peer.height) && typeof peer.synced === "boolean" && peerSources.has(peer.source) &&
        unsignedNumber(peer.connectedSeconds));
      const {id, address, inbound, version, height, synced, source, connectedSeconds} = peer;
      ids.add(id);
      return {id, address, inbound, version, height, synced, source, connectedSeconds};
    });
    const selfKey=result.selfKey;
    requireData(typeof selfKey==="string" && /^[a-f0-9]{128}$/.test(selfKey));
    return {listening: result.listening, port: result.port, selfId: result.selfId, selfKey, peers};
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

  async function detail(b,page) {
    const head = await at();
    await recheck(b);
    const rows = [row("Hash", b.hash),row("Height",b.height)];
    addLocation(rows,b,head);
    if (b.height) rows.push(link("Parent", b.parent));
    const raw = b.raw;
    if (b.height && raw.miner != null) rows.push(link("Miner",address(raw.miner)));
    if (raw.extraData != null) {
      const length = bytes(raw.extraData,32);
      if (b.height) {
        // consensus.go commits the mode in byte zero, with the remaining
        // bytes committing to evidence unavailable through the archive RPC.
        requireData(length === 32 && /^0x0[01]/.test(raw.extraData));
        rows.push(row("Mining mode",raw.extraData[3] === "1" ? "RasterPool" : "Solo"),
          row("Work","Strong block · weak and late proof counts unavailable locally"));
      }
      rows.push(row("Extra data",raw.extraData));
    }
    addQuantities(rows,raw,{gasUsed:"Gas used",gasLimit:"Gas limit",baseFeePerGas:"Base fee (wei/gas)",
      size:"Size (bytes)",difficulty:"Block difficulty",totalDifficulty:"Total difficulty"});
    if (raw.gasUsed != null && raw.baseFeePerGas != null) {
      rows.push(row("Base fee burned",xrc(quantity(raw.gasUsed)*quantity(raw.baseFeePerGas))));
    }
    for (const [key,label] of Object.entries({stateRoot:"State root",transactionsRoot:"Transactions root",
      receiptsRoot:"Receipts root",mixHash:"Mix hash",sha3Uncles:"Uncles hash"})) {
      if (raw[key] != null) rows.push(row(label,digest(raw[key])));
    }
    if (raw.nonce != null) {
      requireData(bytes(raw.nonce,8) === 8);
      rows.push(row("Block nonce",raw.nonce));
    }
    rows.push(row("Transactions", b.transactions.length));
    pageRows(rows,"Transactions",b.hash+":tx:",page,b.transactions.length,32,
      i=>rows.push(link("Transaction " + (i + 1),b.transactions[i])));
    await recheck(head);
    return {title: "Block #" + b.height, rows};
  }

  // The bundled node has no address index. Inspect only recent transaction
  // envelopes, never a full block of input data or a remote history service.
  async function activity(owner,head) {
    const rows = [], refs = [];
    let current = head;
    let blocks = 0;
    do {
      blocks++;
      if (current.raw.miner != null && current.height && address(current.raw.miner) === owner) {
        rows.push(link("Mined block","#"+current.height,current.hash));
      }
      for (let i=current.transactions.length-1; i>=0 && refs.length<16; i--) {
        refs.push({hash:current.transactions[i],index:i,blockHash:current.hash,height:current.height});
      }
      if (!current.height || blocks === 8 || refs.length === 16) break;
      const parent = await at(current.height - 1n);
      requireData(parent.hash === current.parent,changed);
      current = parent;
    } while (true);
    for (let i=0;i<refs.length;i+=4) {
      const batch = refs.slice(i,i+4);
      const txs = await Promise.all(batch.map(ref=>read("eth_getTransactionByHash",ref.hash)));
      for (const [j,tx] of txs.entries()) {
        const ref = batch[j];
        requireData(tx && digest(tx.hash) === ref.hash && digest(tx.blockHash) === ref.blockHash &&
          quantity(tx.blockNumber) === ref.height && quantity(tx.transactionIndex) === BigInt(ref.index),changed);
        const from = address(tx.from);
        const to = tx.to === null ? null : address(tx.to);
        if (from !== owner && to !== owner) continue;
        const direction = from === to ? "Self" : from === owner ? "From account" : "To account";
        rows.push(link(direction+" · #"+ref.height,ref.hash));
      }
    }
    rows.unshift(row("Recent activity",blocks+" latest block(s) checked for mining and "+refs.length+
      " recent transaction(s) checked for sender or recipient. Excludes logs, internal calls and rewards."));
    if (rows.length === 1) rows.push(row("Matches","None in this sample"));
    return rows;
  }

  async function account(owner,page) {
    const head = await at();
    const [balance,nonce,code] = await Promise.all(["eth_getBalance","eth_getTransactionCount","eth_getCode"]
      .map(method=>read(method,owner,tag(head.height))));
    const length = bytes(code);
    const rows = [row("Address",owner),row("Balance",xrc(quantity(balance))),
      link("At block","#"+head.height,head.hash),row("Nonce",quantity(nonce)),
      row("Account type",length ? "Contract with deployed code" :
        BigInt(owner) >= 1n && BigInt(owner) <= 9n ? "Precompiled contract" :
        "No deployed code · externally owned or unused address possible")];
    showBytes(rows,"Runtime code",owner+":code:",code,page);
    if (page === 1) {
      try { rows.push(...await activity(owner,head)); }
      catch { rows.push(row("Recent activity","Unavailable for this local snapshot. Refresh to retry.")); }
    }
    await recheck(head);
    return {title:"Local account",rows};
  }

  async function transaction(hash,section,page) {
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
    const gas = quantity(receipt.gasUsed);
    const price = quantity(receipt.effectiveGasPrice);
    const rows = [
      row("Hash", hash), row("Execution", receipt.status === "0x1" ? "Succeeded" : "Reverted"),
      link("Block", "#" + height, inclusion.hash), row("Transaction index", index),
      link("From", address(tx.from)), tx.to === null ? row("To", "Contract creation") : link("To", address(tx.to)),
      row("Requested value",xrc(quantity(tx.value))), row("Fee",xrc(gas * price)),
      row("Gas used",gas),row("Effective gas price (wei)",price)
    ];
    addLocation(rows,inclusion,head);
    if (receipt.contractAddress != null) {
      requireData(tx.to === null && receipt.status === "0x1");
      rows.push(link("Created contract",address(receipt.contractAddress)));
    }
    if (tx.chainId != null) requireData(quantity(tx.chainId) === 45780n);
    if (tx.type != null) rows.push(row("Type",["Legacy","Access list","Dynamic fee"][Number(quantity(tx.type,2n))]));
    addQuantities(rows,tx,{chainId:"Chain ID",nonce:"Nonce",gas:"Gas limit",maxFeePerGas:"Maximum fee (wei/gas)",
      maxPriorityFeePerGas:"Maximum tip (wei/gas)"});
    addQuantities(rows,receipt,{cumulativeGasUsed:"Cumulative gas used"});
    if (inclusion.raw.baseFeePerGas != null) {
      const base = quantity(inclusion.raw.baseFeePerGas);
      requireData(price >= base);
      rows.push(row("Base fee burned",xrc(gas * base)),row("Priority fee",xrc(gas * (price-base))));
    }
    if (tx.input != null) showBytes(rows,"Input",hash+":input:",tx.input,section === "input" ? page : 1);
    else requireData(section !== "input",missingPage);

    // Only the current page reaches the renderer. A long data field has its
    // own byte cursor, independent of the receipt's log list.
    const logs = receipt.logs === undefined ? [] : receipt.logs;
    requireData(Array.isArray(logs) && logs.length <= 4096);
    rows.push(row("Receipt logs",logs.length));
    const logNumber = section.startsWith("log") && section !== "logs" ? Number(section.slice(3)) : 0;
    requireData(logNumber <= logs.length,missingPage);
    const logPage = logNumber ? Math.ceil(logNumber / 8) : section === "logs" ? page : 1;
    pageRows(rows,"Logs",hash+":logs:",logPage,logs.length,8,i=>{
      const log = logs[i];
      requireData(log && !log.removed && (log.transactionHash == null || digest(log.transactionHash) === hash) &&
        (log.blockHash == null || digest(log.blockHash) === inclusion.hash) &&
        (log.blockNumber == null || quantity(log.blockNumber) === height) &&
        (log.transactionIndex == null || quantity(log.transactionIndex) === index),changed);
      rows.push(link("Log "+(i+1)+" · emitter",address(log.address)));
      if (log.logIndex != null) rows.push(row("Block log index",quantity(log.logIndex)));
      const topics = log.topics === null ? [] : log.topics;
      requireData(Array.isArray(topics) && topics.length <= 4);
      topics.forEach((topic,n)=>rows.push(row("Topic "+n,digest(topic))));
      showBytes(rows,"Log "+(i+1)+" data",hash+":log"+(i+1)+":",log.data,logNumber === i+1 ? page : 1);
    });
    await recheck(head);
    return {title:"Local transaction",rows};
  }

  async function lookup(input = "") {
    const help = "Enter a block height, block hash, transaction hash or 0x address.";
    requireData(typeof input === "string" && input.length <= 96, help);
    const [query,section="",cursor] = input.trim().split(":");
    if (input.includes(":")) {
      requireData(/^(?:0x[0-9a-fA-F]{64}:(?:tx|input|logs|log[1-9]\d{0,3})|0x[0-9a-fA-F]{40}:code):[1-9]\d{0,3}$/.test(input.trim()),help);
    }
    const page = cursor ? Number(cursor) : 1;
    const height = /^(0|[1-9][0-9]{0,18})$/.test(query) ? BigInt(query) : null;
    const owner = addressPattern.test(query) ? address(query) : null;
    requireData(!query || owner || hashPattern.test(query) || (height !== null && height <= maxHeight), help);
    await identify();
    if (!query) return recent();
    if (owner) return account(owner,page);
    if (height !== null) return detail(await at(height),page);
    const hash = digest(query);
    const raw = await read("eth_getBlockByHash", hash, false);
    if (raw === null) {
      requireData(section !== "tx",missingPage);
      return transaction(hash,section,page);
    }
    requireData(!section || section === "tx",missingPage);
    const result = block(raw);
    requireData(result.hash === hash);
    return detail(result,page);
  }

  return Object.freeze({health, lookup, peerStatus});
}

module.exports = {createChainView};
