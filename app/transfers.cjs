"use strict";
const {publicAgent}=require("./transport.cjs");

const https = require("node:https");
const {getAddress, id, dataSlice, formatEther, parseEther, MaxUint256, Transaction} = require("ethers");

const chainId = 45780;
const genesis = "0xa985b5600739efbcbf66ae28f0d80a99be407e1610acc463a15b3b3a9af2d5fb";
const rewardBook = getAddress(dataSlice(id("RasterChain/45780/rewards/1"), 12));
const gasLimit = 21000n;
const priceLimit = 100_000_000_000n;
const rpcFailure = "RasterChain RPC unavailable or returned an invalid response.";
const changed = "The network or account changed. Review the transfer again.";
let nextID = 0;

// One fixed HTTPS POST. Never follow a redirect, retry a submission, or
// expose a raw RPC error (some gateways echo the request in their errors).
function defaultRPC(method, params) {
  const requestID = ++nextID;
  const payload = Buffer.from(JSON.stringify({jsonrpc: "2.0", id: requestID, method, params}));
  if (payload.length > 4096) throw new Error(rpcFailure);
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error(rpcFailure));
    const request = https.request("https://rpc.rasterchain.org/", {
      method: "POST", agent: publicAgent(), signal: AbortSignal.timeout(8000), maxHeaderSize: 16384,
      headers: {"Content-Type": "application/json", "Content-Length": payload.length}
    }, response => {
      response.on("error", fail);
      response.on("aborted", fail);
      if (response.statusCode !== 200) {
        response.destroy();
        return fail();
      }
      const chunks = [];
      let size = 0;
      response.on("data", chunk => {
        size += chunk.length;
        if (size > 512 * 1024) {
          response.destroy();
          return fail();
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        try {
          const row = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!response.complete || row?.jsonrpc !== "2.0" || row.id !== requestID ||
              "error" in row || !Object.hasOwn(row, "result")) return fail();
          resolve(row.result);
        } catch { fail(); }
      });
    });
    request.on("error", fail);
    request.end(payload);
  });
}

function address(input) {
  if (typeof input === "string" && /^0x[0-9a-fA-F]{40}$/.test(input)) {
    try {
      const value = getAddress(input);
      // Zero and the precompiles in the pinned London profile report empty code.
      if (BigInt(value) > 9n && value !== rewardBook) return value;
    } catch {}
  }
  throw new Error("Use a valid, non-reserved XRC account address.");
}

function wei(input) {
  if (typeof input === "string" && /^(0|[1-9][0-9]{0,59})(\.[0-9]{1,18})?$/.test(input)) {
    try {
      const amount = parseEther(input);
      if (amount > 0n && amount <= MaxUint256) return amount;
    } catch {}
  }
  throw new Error("Enter a positive XRC amount with up to 18 decimal places.");
}

function quantity(input) {
  if (typeof input !== "string" || !/^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(input)) {
    throw new Error(rpcFailure);
  }
  return BigInt(input);
}

function hash(input) {
  if (typeof input !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(input) || BigInt(input) === 0n) {
    throw new Error(rpcFailure);
  }
  return input.toLowerCase();
}

function createTransfers(rpc = defaultRPC) {
  const reviews = new WeakSet();
  const busy = new Set();
  async function read(method, ...params) {
    try { return await rpc(method, params); }
    catch { throw new Error(rpcFailure); }
  }

  async function block(tag) {
    const result = await read("eth_getBlockByNumber", tag, false);
    const number = quantity(result?.number);
    if (number > 0x7fffffffffffffffn || (tag !== "latest" && number !== quantity(tag))) {
      throw new Error(rpcFailure);
    }
    const digest = hash(result.hash);
    if ((number === 0n) !== (digest === genesis)) throw new Error("Unexpected RasterChain genesis.");
    return {number, tag: result.number, hash: digest, transactions: result.transactions};
  }

  async function identify() {
    const [chain, origin] = await Promise.all([read("eth_chainId"), block("0x0")]);
    if (quantity(chain) !== BigInt(chainId) || origin.hash !== genesis) {
      throw new Error("Expected RasterChain mainnet 45780.");
    }
  }

  async function balance(input) {
    const owner = address(input);
    await identify();
    const head = await block("latest");
    const funds = quantity(await read("eth_getBalance", owner, head.tag));
    if ((await block(head.tag)).hash !== head.hash) throw new Error(changed);
    return {address: owner, balance: formatEther(funds), height: head.number.toString()};
  }

  // The archive accepts explicit block numbers, not pending state. Pin
  // all account reads together and retry once if the chain advances.
  async function inspect(from, to, prior) {
    await identify();
    for (let attempt = 0; attempt < 2; attempt++) {
      const head = await block("latest");
      if (prior && head.number < prior.number) throw new Error(changed);
      const [funds, count, sender, recipient, price] = await Promise.all([
        read("eth_getBalance", from, head.tag), read("eth_getTransactionCount", from, head.tag),
        read("eth_getCode", from, head.tag), read("eth_getCode", to, head.tag), read("eth_gasPrice")
      ]);
      if (prior && (prior.number === head.number ? head : await block(prior.tag)).hash !== prior.hash) {
        throw new Error(changed);
      }
      const end = await block("latest");
      if (end.number !== head.number || end.hash !== head.hash) continue;
      if (sender !== "0x" || recipient !== "0x") throw new Error("Only plain XRC account transfers are supported.");
      const nonce = quantity(count);
      const minimum = quantity(price);
      if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Unsupported account nonce.");
      if (minimum === 0n || minimum > priceLimit) throw new Error("Network fee outside the wallet limit.");
      return {head, funds: quantity(funds), nonce: Number(nonce), minimum};
    }
    throw new Error(changed);
  }

  async function review(sender, recipient, amount, retry) {
    const from = address(sender);
    const to = address(recipient);
    if (from === to) throw new Error("Choose a different recipient.");
    const value = wei(amount);
    const {head, funds, nonce, minimum} = await inspect(from, to);
    // The node quotes the next base fee and permits zero tip. Reserve
    // up to twice that price, never more than 0.0021 XRC for 21,000 gas.
    let maxFeePerGas = minimum * 2n > priceLimit ? priceLimit : minimum * 2n;
    if (retry) {
      if (retry.nonce !== nonce) throw new Error("Account nonce changed. Check account history before retrying.");
      maxFeePerGas = BigInt(retry.maxFeePerGas);
      if (maxFeePerGas < minimum || maxFeePerGas > priceLimit) {
        throw new Error("The original fee cap cannot be used now. Check the receipt again later.");
      }
    }
    const maximum = gasLimit * maxFeePerGas;
    if (funds < value + maximum) throw new Error("Insufficient XRC for the amount and maximum fee.");
    const tx = Object.freeze({type: 2, chainId, nonce, to, value, gasLimit, maxFeePerGas,
      maxPriorityFeePerGas: 0n, data: "0x"});
    const quote = Object.freeze({from, to, retryHash: retry ? hash(retry.hash) : undefined,
      amount: formatEther(value), fee: formatEther(maximum),
      total: formatEther(value + maximum), nonce, chainId, height: head.number.toString(),
      expires: Date.now() + 120000, tx, head: Object.freeze({number: head.number, tag: head.tag, hash: head.hash})});
    reviews.add(quote);
    return quote;
  }

  async function send(wallet, quote, onSigned) {
    if (!reviews.delete(quote) || Date.now() >= quote.expires || typeof onSigned !== "function" ||
        address(wallet?.address) !== quote.from || busy.has(quote.from)) throw new Error(changed);
    busy.add(quote.from);
    try {
      const {tx} = quote;
      const check = await inspect(quote.from, quote.to, quote.head);
      if (check.nonce !== tx.nonce || check.minimum > tx.maxFeePerGas ||
          check.funds < tx.value + gasLimit * tx.maxFeePerGas || Date.now() >= quote.expires) {
        throw new Error(changed);
      }
      let raw, digest;
      try {
        raw = await wallet.signTransaction(tx);
        const signed = Transaction.from(raw);
        if (signed.from !== quote.from || signed.unsignedSerialized !== Transaction.from(tx).unsignedSerialized) {
          throw new Error();
        }
        digest = hash(signed.hash);
      } catch { throw new Error("Could not sign the reviewed XRC transfer locally."); }
      if (quote.retryHash && quote.retryHash !== digest) {
        throw new Error("The signed transfer differs from the saved hash. Nothing was submitted.");
      }
      try { await onSigned(digest); }
      catch { throw new Error("Could not save the transaction hash. Nothing was submitted."); }
      try {
        if (hash(await rpc("eth_sendRawTransaction", [raw])) !== digest) throw new Error();
      } catch {
        const err = new Error("Submission is uncertain. Check the saved transaction hash before sending again.");
        err.code = "SUBMISSION_UNKNOWN";
        err.hash = digest;
        throw err;
      }
      return {hash: digest};
    } finally {
      busy.delete(quote.from);
    }
  }

  async function receipt(input, sender, savedNonce) {
    const digest = hash(input);
    await identify();
    const pending = {status: "pending", confirmations: "0"};
    const row = await read("eth_getTransactionReceipt", digest);
    if (row === null && savedNonce === undefined) return pending;
    const head = await block("latest");
    // Pin the account cursor to the same head as the receipt. A consumed
    // nonce by itself cannot establish inclusion or success.
    const count = savedNonce === undefined ? undefined :
      quantity(await read("eth_getTransactionCount", address(sender), head.tag));
    if (count !== undefined && count > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(rpcFailure);
    async function finish(result) {
      if ((await block(head.tag)).hash !== head.hash) throw new Error(changed);
      return count === undefined ? result : {...result,accountNonce:Number(count)};
    }
    if (row === null) return finish(count > BigInt(savedNonce) ? {status:"replaced", confirmations:"0"} : pending);
    if (hash(row?.transactionHash) !== digest || !["0x0", "0x1"].includes(row.status)) throw new Error(rpcFailure);
    const height = quantity(row.blockNumber);
    const index = quantity(row.transactionIndex);
    if (height === 0n || index > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(rpcFailure);
    if (height > head.number) return finish(pending);
    const included = await block(row.blockNumber);
    if (included.hash !== hash(row.blockHash)) return finish(pending);
    if (!Array.isArray(included.transactions) || hash(included.transactions[Number(index)]) !== digest) {
      throw new Error(rpcFailure);
    }
    if (count !== undefined && count <= BigInt(savedNonce)) throw new Error(changed);
    return finish({status: row.status === "0x1" ? "confirmed" : "reverted",
      confirmations: (head.number - height + 1n).toString()});
  }

  return Object.freeze({balance, review, send, receipt});
}

module.exports = {createTransfers};
