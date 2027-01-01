"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const deriveKey = require("node:util").promisify(crypto.scrypt);

const accountPath = "m/44'/60'/0'/0";
const format = "RasterChain-Desktop-45780-v1";
const maxAccounts = 100;
const journalLimit = 256;
const profileLimit = 8 * 1024 * 1024;

const txHash = /^0x[0-9a-f]{64}$/i;

function createVault(directory, transfers, confirm, utilities = {}) {
  const filename = path.join(directory, "wallet-v1.json");
  const profile = path.join(directory, "accounts-v1.json");
  let session = null;
  let generated;
  let challenge;
  let quote;
  let timer;
  let expireAfter = 5 * 60_000;
  let busy = false;
  let generation = 0;

  function lock() {
    clearTimeout(timer);
    ++generation;
    session = generated = challenge = quote = null;
  }

  function touch() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      lock();
      utilities.locked?.();
    }, expireAfter);
    timer.unref();
  }

  async function exists() {
    try {
      const info = await fs.lstat(filename);
      if (!info.isFile() || info.size > 8192) throw Error();
      return true;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw Error("Unable to open the wallet file. Check your user profile.");
    }
  }

  async function save(file, value, initial = false) {
    await fs.mkdir(directory, {recursive:true, mode:0o700});
    const tmp = file + "." + crypto.randomUUID() + ".tmp";
    const handle = await fs.open(tmp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify(value));
        await handle.sync();
      } finally { await handle.close(); }
      // Create the first vault without replacing an existing one.
      if (initial) await fs.link(tmp, file);
      else await fs.rename(tmp, file);
      // A flushed file alone does not commit the new directory entry.
      // Node does not support opening directory handles this way on Windows.
      if (process.platform !== "win32") {
        const parent = await fs.open(directory, "r");
        try { await parent.sync(); } finally { await parent.close(); }
      }
    } finally {
      await fs.unlink(tmp).catch(()=>{});
    }
  }

  function checkPassword(password) {
    if (typeof password !== "string" || password.length < 12 || password.length > 1024 ||
        password.trim().length < 12) throw Error("Use a password of 12 to 1024 characters.");
  }
  async function keyFor(password, salt) {
    checkPassword(password);
    return deriveKey(password, salt, 32, {N:131072, r:8, p:1, maxmem:256*1024*1024});
  }

  function parse(secret) {
    const {HDNodeWallet, Mnemonic, Wallet} = require("ethers");
    if (typeof secret !== "string" || secret.length > 512) throw Error("Invalid wallet backup.");
    const value = secret.trim().replace(/\s+/g," ");
    try {
      if (/^(0x)?[a-f0-9]{64}$/i.test(value)) {
        const key = new Wallet("0x"+value.replace(/^0x/i,""));
        return {hd:false, first:key.address, secret:key.privateKey};
      }
      if ([12,24].includes(value.split(" ").length) && Mnemonic.isValidMnemonic(value)) {
        const root = HDNodeWallet.fromPhrase(value, "", accountPath).neuter();
        return {hd:true, first:root.deriveChild(0).address, root, secret:value};
      }
    } catch {}
    throw Error("Check the English recovery phrase or private key.");
  }

  async function seal(record, password) {
    const salt = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const key = await keyFor(password, salt);
    try {
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(format));
      const data = Buffer.concat([cipher.update(record.secret,"utf8"), cipher.final()]);
      return {format, salt:salt.toString("hex"), iv:iv.toString("hex"),
              tag:cipher.getAuthTag().toString("hex"), data:data.toString("hex")};
    } finally { key.fill(0); }
  }

  async function decrypt(password) {
    if (!await exists()) throw Error("Create or restore your wallet first.");
    try {
      const file = JSON.parse(await fs.readFile(filename, "utf8"));
      if (file.format !== format || !/^[a-f0-9]{64}$/.test(file.salt) ||
          !/^[a-f0-9]{24}$/.test(file.iv) || !/^[a-f0-9]{32}$/.test(file.tag) ||
          !/^(?:[a-f0-9]{2}){1,512}$/.test(file.data)) throw Error();
      const key = await keyFor(password, Buffer.from(file.salt,"hex"));
      let clear;
      try {
        const cipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(file.iv,"hex"));
        cipher.setAAD(Buffer.from(format));
        cipher.setAuthTag(Buffer.from(file.tag,"hex"));
        clear = Buffer.concat([cipher.update(Buffer.from(file.data,"hex")),cipher.final()]);
        return parse(clear.toString("utf8"));
      } finally {
        key.fill(0);
        clear?.fill(0);
      }
    } catch { throw Error("Incorrect password or damaged wallet file."); }
  }

  function ensureCurrent(token) {
    if (token !== generation) throw Error("Wallet locked. Unlock it again.");
  }
  function activeAddress() {
    if (!session) throw Error("Unlock the wallet first.");
    return session.accounts[session.index];
  }
  async function state() {
    const present = await exists();
    const pending = session?.pending[session.index] ?? null;
    return {exists:present, unlocked:!!session, accounts:session?.accounts.slice() || [],
      index:session?.index ?? 0, hd:session?.hd ?? false,
      pending, canRetry:!!pending && !!session.journal[session.index]?.some(item=>item.hash === pending)};
  }
  function metadata({first,index,count,pending,latest,journal}) {
    const fields = {first,index,count,pending,latest,journal};
    // Detect accidental damage, including well-formed JSON with a missing hash.
    const checksum = crypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex");
    return {...fields,checksum};
  }

  async function readProfile(record, allowMissing = false) {
    try {
      const info = await fs.lstat(profile);
      if (!info.isFile() || info.size > profileLimit) throw Error();
      const saved = JSON.parse(await fs.readFile(profile,"utf8"));
      if (saved.first !== record.first || !Number.isInteger(saved.count) ||
          saved.count < 1 || saved.count > (record.hd ? maxAccounts : 1) ||
          !Number.isInteger(saved.index) || saved.index < 0 || saved.index >= saved.count ||
          !saved.pending || typeof saved.pending !== "object" || Array.isArray(saved.pending) ||
          Object.entries(saved.pending).some(([index,hash])=> !/^(0|[1-9]\d?)$/.test(index) ||
            Number(index) >= saved.count || typeof hash !== "string" || !txHash.test(hash))) throw Error();
      if (saved.checksum !== metadata(saved).checksum) throw Error();
      // A previous draft only saved the latest payment. Preserve it but
      // never infer the contents of missing earlier payments.
      if (saved.journal === undefined) {
        const legacy = saved.latest === undefined ? {} : saved.latest;
        if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) throw Error();
        saved.journal = Object.fromEntries(Object.entries(legacy).map(([key,item])=>[key,[item]]));
      } else if (saved.latest !== undefined) throw Error();
      if (!saved.journal || typeof saved.journal !== "object" || Array.isArray(saved.journal)) throw Error();
      for (const [index,entries] of Object.entries(saved.journal)) {
        if (!/^(0|[1-9]\d?)$/.test(index) || Number(index) >= saved.count ||
            !Array.isArray(entries) || !entries.length || entries.length > journalLimit) throw Error();
        const hashes = new Set();
        let previous = -1;
        for (const item of entries) {
          if (typeof item?.hash !== "string" || !txHash.test(item.hash) || hashes.has(item.hash) ||
            typeof item.to !== "string" || !/^0x[0-9a-f]{40}$/i.test(item.to) ||
            typeof item.amount !== "string" || !/^[0-9]{1,60}(\.[0-9]{1,18})?$/.test(item.amount) ||
            !Number.isSafeInteger(item.nonce) || item.nonce <= previous ||
            typeof item.maxFeePerGas !== "string" || !/^[1-9]\d{0,11}$/.test(item.maxFeePerGas)) throw Error();
          hashes.add(item.hash);
          previous = item.nonce;
        }
        if (saved.pending[index] && !hashes.has(saved.pending[index])) throw Error();
      }
      return saved;
    } catch (error) {
      if (allowMissing && error.code === "ENOENT") return null;
      throw Error("Cannot read account history. Preserve both wallet files. Restore the matching backup in a clean profile and check past transfers before sending.");
    }
  }

  async function persist(view) {
    const current = await readProfile({first:view.accounts[0], hd:view.hd});
    if (current.checksum !== view.checksum) throw Error("Account history changed. Lock the wallet and unlock it again.");
    const next = metadata({first:view.accounts[0],index:view.index,count:view.accounts.length,
      pending:view.pending, journal:view.journal});
    if (Buffer.byteLength(JSON.stringify(next)) > profileLimit) throw Error("Account history storage limit reached. Preserve both wallet files.");
    await save(profile, next);
    view.checksum = next.checksum;
  }

  async function unlock(record, token) {
    const meta = await readProfile(record);
    const accounts = [record.first];
    while (accounts.length < meta.count) accounts.push(record.root.deriveChild(accounts.length).address);
    ensureCurrent(token);
    session = {hd:record.hd, root:record.root, accounts, index:meta.index,
      pending:meta.pending, journal:meta.journal, checksum:meta.checksum};
    generated = challenge = quote = null;
    touch();
    return state();
  }

  async function perform(action, input, token) {
    if (action === "generate" || action === "challenge" || action === "create" || action === "restore") {
      if (await exists()) throw Error("A wallet already exists on this installation.");
      ensureCurrent(token);
      if (action === "generate") {
        try {
          await fs.lstat(profile);
          throw Error("Account history already exists. Choose Restore with your original backup to resume setup.");
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        ensureCurrent(token);
        challenge = null;
        generated = require("ethers").Mnemonic.fromEntropy(crypto.randomBytes(16)).phrase;
        touch();
        return generated;
      }
      if (action === "challenge") {
        if (!generated) throw Error("Backup confirmation expired. Start wallet setup again.");
        if (!challenge) {
          // Pick one position in each third. Retries keep the same questions.
          challenge = [1,5,9].map(first=>first + crypto.randomInt(4));
          touch();
        }
        return challenge.slice();
      }
      if (action === "create") {
        if (!generated || !challenge) throw Error("Backup confirmation expired. Start wallet setup again.");
        const words = generated.split(" ");
        if (!Array.isArray(input.answers) || input.answers.length !== challenge.length ||
            !challenge.every((position,i)=>input.answers[i] === words[position-1])) {
          throw Error("The requested words did not match. Check your backup and try again.");
        }
      }
      const record = parse(action === "create" ? generated : input.secret);
      const encrypted = await seal(record,input.password);
      ensureCurrent(token);
      // Publish the encrypted vault last. A crash in between can be resumed
      // using the same backup, never by replacing an unrelated account file.
      if (!await readProfile(record, true)) {
        await save(profile, metadata({first:record.first,index:0,count:1,pending:{},journal:{}}), true);
      }
      ensureCurrent(token);
      await save(filename, encrypted, true);
      return unlock(record,token);
    }
    if (action === "unlock") return unlock(await decrypt(input.password),token);
    const from = activeAddress();
    const view = session;
    const entries = view.journal[view.index] || [];
    const latest = entries.at(-1);
    const pending = view.pending[view.index];
    if (action === "select" || action === "add") {
      const next = {...view, accounts:view.accounts.slice()};
      if (action === "add") {
        if (!view.hd || view.accounts.length >= maxAccounts) throw Error("No additional accounts are available.");
        next.index = next.accounts.length;
        next.accounts.push(view.root.deriveChild(next.index).address);
      } else {
        if (!Number.isInteger(input.index) || !view.accounts[input.index]) throw Error("Select a valid account.");
        next.index = input.index;
      }
      await persist(next);
      ensureCurrent(token);
      session = next;
      quote = null;
      touch();
      return state();
    }
    if (action === "history") return utilities.history(from);
    if (action === "copy") return utilities.copy(from);
    if (action === "explorer" && txHash.test(input.hash)) return utilities.explorer(input.hash);
    if (action === "balance") return transfers.balance(from);
    if (action === "receipt" && typeof input.hash === "string" && txHash.test(input.hash)) {
      const tracked = entries.find(item=>item.hash === input.hash);
      const {accountNonce,...receipt} = await transfers.receipt(input.hash,from,tracked?.nonce);
      ensureCurrent(token);
      if (!tracked && pending !== input.hash) return receipt;
      let required;
      if (tracked) {
        if (!Number.isSafeInteger(accountNonce) || accountNonce < 0) throw Error("Cannot verify account nonce. Check the receipt again.");
        if (accountNonce <= latest.nonce) {
          required = entries.find(item=>item.nonce === accountNonce)?.hash;
          if (!required) {
            quote = null;
            throw Error("Missing saved payment for nonce " + accountNonce + ". Check account history and restore the original payment record or wait for inclusion. Do not resend a different payment.");
          }
        }
      }
      if (!required && receipt.status === "pending") required = input.hash;
      if (pending !== required) {
        quote = null;
        const next = {...view, pending:{...view.pending}};
        if (required) next.pending[view.index] = required;
        else delete next.pending[view.index];
        await persist(next);
        ensureCurrent(token);
        session = next;
      }
      if (required && required !== input.hash) receipt.nextPending = required;
      return receipt;
    }
    if (action === "review") {
      quote = null;
      if (pending || latest) {
        await perform("receipt", {hash:pending || latest.hash}, token);
        ensureCurrent(token);
        if (session.pending[session.index]) {
          if (!latest) throw Error("This older wallet has only a transaction hash. Check its receipt and wait for inclusion. Do not resend.");
          throw Error("Previous transfer is still pending. Check its hash before sending again.");
        }
      }
      const details = await transfers.review(from,input.to,input.amount);
      ensureCurrent(token);
      if (latest && details.nonce <= latest.nonce) throw Error("The previous transfer changed. Check its receipt again.");
      const id = crypto.randomUUID();
      quote = {id, details};
      touch();
      const {to,amount,fee,total,nonce,chainId} = details;
      return {id,from,to,amount,fee,total,expires:details.expires,nonce:String(nonce),chainId:String(chainId)};
    }
    if (action === "send" || action === "retry") {
      let details;
      if (action === "retry") {
        quote = null;
        if (!pending || input.hash !== pending) {
          throw Error("Select the saved pending transfer before retrying.");
        }
        const retry = entries.find(item=>item.hash === pending);
        if (!retry) throw Error("This older wallet has only a transaction hash. Check its receipt and wait for inclusion. Do not resend.");
        await perform("receipt", {hash:pending}, token);
        ensureCurrent(token);
        if (!session.pending[view.index]) throw Error("This nonce was already used. Check the receipt and account history.");
        if (session.pending[view.index] !== pending) throw Error("The required payment changed. Check the displayed hash before retrying.");
        details = await transfers.review(from,retry.to,retry.amount,retry);
        ensureCurrent(token);
      } else if (pending || !quote || quote.id !== input.id || from !== quote.details.from) {
        throw Error("Review the transfer again.");
      } else details = quote.details;
      const record = await decrypt(input.password);
      ensureCurrent(token);
      const {HDNodeWallet, Wallet} = require("ethers");
      const wallet = record.hd ? HDNodeWallet.fromPhrase(record.secret,"",accountPath+"/"+view.index) : new Wallet(record.secret);
      if (wallet.address !== from) throw Error("Wallet has changed. Lock and unlock again.");
      if (!await confirm(details)) throw Error("Transfer canceled.");
      ensureCurrent(token);
      quote = null;
      touch();
      return transfers.send(wallet, details, async hash=>{
        ensureCurrent(token);
        // Keep only the public fields needed to reproduce this exact type-2
        // payment. Never persist the signature or the encoded transaction.
        const item = {hash,to:details.to,amount:details.amount,nonce:details.nonce,
          maxFeePerGas:details.tx.maxFeePerGas.toString()};
        // A retry must preserve subsequent records. Only a new transfer
        // advances the bounded window after all older nonces were consumed.
        const journal = details.retryHash ? view.journal :
          {...view.journal,[view.index]:[...entries,item].slice(-journalLimit)};
        const next = {...view,pending:{...view.pending,[view.index]:hash},journal};
        await persist(next);
        ensureCurrent(token);
        session = next;
      });
    }
    throw Error("Unknown wallet operation.");
  }

  async function invoke(action, input = {}) {
    if (action === "lock") { lock(); return state(); }
    if (action === "state") return state();
    if (action === "discardReview" && !busy) { quote=null; return true; }
    if (action === "revealBackup" && !busy) {
      if (!generated || !challenge) throw Error("Backup confirmation expired. Start wallet setup again.");
      return generated;
    }
    if (busy) throw Error("Another wallet action is in progress.");
    busy = true;
    const token = generation;
    try {
      const result = await perform(action, input, token);
      ensureCurrent(token);
      return result;
    } catch (error) {
      if (error.code === "SUBMISSION_UNKNOWN") throw Error("Submission uncertain. Check the transaction hash before retrying.");
      if (error.code || error.name !== "Error") throw Error("Wallet operation failed. Check the wallet and network status.");
      throw error;
    } finally { busy = false; }
  }
  function activity(){ if (session) touch(); }
  function setTimeoutMinutes(minutes){
    if (![1,2,5,10,15].includes(minutes)) throw Error("Choose a valid lock time.");
    expireAfter=minutes*60000;
    activity();
  }
  return {invoke,lock,activity,setTimeoutMinutes};
}

module.exports = {createVault};
