"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const {createRequire} = require("node:module");
const {Wallet, Transaction, HDNodeWallet, parseEther} = createRequire(require.resolve("../app/package.json"))("ethers");
const {createVault} = require("../app/vault.cjs");
const {createTransfers} = require("../app/transfers.cjs");

const genesis = "0xa985b5600739efbcbf66ae28f0d80a99be407e1610acc463a15b3b3a9af2d5fb";
const head = "0x" + "14".repeat(32);
const password = crypto.randomBytes(24).toString("hex");
const recipient = Wallet.createRandom().address;

function sandbox() {
  const fixture = {nonce:0, chain:"0xb2d4", code:"0x", balance:"0xde0b6b3a7640000", sends:0, approve:true};
  const rpc = async (method, params)=>{
    switch (method) {
      case "eth_chainId": return fixture.chain;
      case "eth_getBlockByNumber":
        return params[0] === "0x0" ? {number:"0x0",hash:genesis} :
          {number:"0x12",hash:head,transactions:[fixture.hash]};
      case "eth_getCode": return fixture.code;
      case "eth_getBalance": return fixture.balance;
      case "eth_getTransactionCount": return "0x" + fixture.nonce.toString(16);
      case "eth_gasPrice": return fixture.price ?? "0x7";
      case "eth_getTransactionReceipt": return fixture.receipt || null;
      case "eth_sendRawTransaction": {
        const tx = Transaction.from(params[0]);
        assert.equal(tx.chainId,45780n);
        assert.equal(tx.type,2);
        assert.equal(tx.from,fixture.from);
        assert.equal(tx.to,recipient);
        assert.equal(tx.value,parseEther("0.01"));
        assert.equal(tx.gasLimit,21000n);
        assert.equal(tx.maxFeePerGas,14n);
        fixture.sends++;
        fixture.hash = tx.hash;
        fixture.raw = params[0];
        if (fixture.uncertain) throw Error("mock response lost");
        return tx.hash;
      }
      default: throw Error("unexpected method");
    }
  };
  fixture.open = dir=>createVault(dir,createTransfers(rpc),async details=>{
    fixture.confirmed=details;
    fixture.onConfirm?.();
    return fixture.approve;
  });
  return fixture;
}

async function folder(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),"wallet-check-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return dir;
}

async function backupAnswers(wallet,phrase) {
  const positions=await wallet.invoke("challenge");
  assert.equal(positions.length,3);
  for (let i=0;i<3;i++) {
    assert.ok(Number.isInteger(positions[i]) && positions[i]>i*4 && positions[i]<=(i+1)*4);
  }
  assert.deepEqual(await wallet.invoke("challenge"),positions);
  return positions.map(position=>phrase.split(" ")[position-1]);
}

test("backup challenge expires, locks and resets when a new phrase is generated",async t=>{
  const dir=await folder(t);
  const store=sandbox().open(dir);
  const original=setTimeout;
  let expire;
  t.mock.method(globalThis,"setTimeout",(callback,delay,...args)=>{
    if (delay===300000) expire=callback;
    return original(callback,delay,...args);
  });
  await assert.rejects(store.invoke("challenge"),/expired/);
  const phrase=await store.invoke("generate");
  await assert.rejects(store.invoke("create",{phrase,password}),/expired/);
  const answers=await backupAnswers(store,phrase);
  expire();
  await assert.rejects(store.invoke("challenge"),/expired/);
  await assert.rejects(store.invoke("create",{answers,password}),/expired/);
  await backupAnswers(store,await store.invoke("generate"));
  await store.invoke("generate");
  await assert.rejects(store.invoke("create",{answers,password}),/expired/);
  await store.invoke("challenge");
  await store.invoke("lock");
  await assert.rejects(store.invoke("create",{answers,password}),/expired/);
  assert.deepEqual(await fs.readdir(dir),[]);
});

test("backup confirmation, encrypted storage, account switch, restart and phrase recovery",async t=>{
  const dir = await folder(t);
  const mock = sandbox();
  const first = mock.open(dir);
  const phrase = await first.invoke("generate");
  const other = Wallet.createRandom().mnemonic.phrase;
  const answers = await backupAnswers(first,phrase);
  await assert.rejects(first.invoke("create",{phrase,password}),/requested words/);
  await assert.rejects(first.invoke("create",{answers:answers.slice(1),password}),/requested words/);
  await assert.rejects(first.invoke("create",{answers:new Array(3),password}),/requested words/);
  for (let i=0;i<3;i++) {
    const wrong=answers.slice();
    wrong[i]=answers[i]==="abandon" ? "zoo" : "abandon";
    await assert.rejects(first.invoke("create",{answers:wrong,password}),/requested words/);
  }
  assert.deepEqual(await fs.readdir(dir),[]);
  const created = await first.invoke("create",{answers,password});
  const address = created.accounts[0];
  assert.ok(address===HDNodeWallet.fromPhrase(phrase).address);
  const second = await first.invoke("add");
  assert.equal(second.index,1);
  assert.ok(second.accounts[1] === HDNodeWallet.fromPhrase(phrase,"","m/44'/60'/0'/0/1").address);
  await first.invoke("select",{index:0});
  first.lock();
  assert.equal((await first.invoke("state")).unlocked,false);
  await assert.rejects(first.invoke("review",{to:recipient,amount:"0.01"}));
  await assert.rejects(first.invoke("restore",{secret:other,password}));
  const back = mock.open(dir);
  await assert.rejects(back.invoke("unlock",{password:password+"x"}));
  const unlocked = await back.invoke("unlock",{password});
  assert.deepEqual(unlocked.accounts,second.accounts);
  assert.equal(unlocked.index,0);
  const recovered = await mock.open(await folder(t)).invoke("restore",{secret:phrase,password});
  assert.equal(recovered.accounts[0],address);
  for (const name of await fs.readdir(dir)) {
    const file = await fs.readFile(path.join(dir,name),"utf8");
    assert.ok(!file.includes(phrase) && !file.includes(password) && !file.includes(HDNodeWallet.fromPhrase(phrase).privateKey));
  }
});

test("single-key restore, cancellation, changed state, exact signed transfer and tracked receipt",async t=>{
  const mock = sandbox();
  const wallet = Wallet.createRandom();
  mock.from = wallet.address;
  const dir = await folder(t);
  const store = mock.open(dir);
  const {invoke} = store;
  const restored = await invoke("restore",{secret:wallet.privateKey,password});
  assert.equal(restored.hd,false);
  assert.equal(restored.accounts[0],wallet.address);
  await assert.rejects(invoke("add"));
  const review = ()=>invoke("review",{to:recipient,amount:"0.01"});
  mock.chain = "0x1";
  await assert.rejects(review());
  mock.chain = "0xb2d4";
  mock.code = "0x1234";
  await assert.rejects(review());
  mock.code = "0x";
  assert.equal((await invoke("balance")).balance, "1.0");
  for (const amount of ["0","-1","1e-3","0.1234567890123456789","2"]) {
    await assert.rejects(invoke("review",{to:recipient,amount}));
  }
  const quote = await review();
  assert.equal(quote.from,wallet.address);
  assert.equal(quote.chainId,"45780");
  assert.ok(!("tx" in quote));
  const send = id=>invoke("send",{id,password});
  await assert.rejects(invoke("send",{id:quote.id,password:password+"x"}));
  mock.approve=false;
  await assert.rejects(send(quote.id));
  mock.approve=true;
  mock.nonce=1;
  await assert.rejects(send(quote.id));
  assert.equal(mock.sends,0);
  mock.nonce=0;
  const fresh = await review();
  const {hash} = await send(fresh.id);
  assert.equal(mock.sends,1);
  assert.equal(hash,mock.hash);
  await assert.rejects(send(fresh.id));
  const restarted = mock.open(dir);
  assert.equal((await restarted.invoke("unlock",{password})).pending,hash);
  await assert.rejects(restarted.invoke("review",{to:recipient,amount:"0.01"}));
  mock.receipt={transactionHash:hash,transactionIndex:"0x0",blockNumber:"0x12",blockHash:head,status:"0x1"};
  mock.nonce=1;
  assert.equal((await invoke("receipt",{hash})).status,"confirmed");
  assert.equal((await invoke("state")).pending,null);
  const after = mock.open(dir);
  assert.equal((await after.invoke("unlock",{password})).pending,null);
  mock.nonce=1;
  assert.equal((await after.invoke("review",{to:recipient,amount:"0.01"})).nonce,"1");
  mock.receipt.blockHash = genesis;
  assert.equal((await invoke("receipt",{hash})).status,"pending");
  assert.equal(mock.sends,1);
});

test("uncertain RPC response persists local hash and blocks an automatic duplicate",async t=>{
  const mock=sandbox();
  const dir=await folder(t);
  const wallet=mock.open(dir);
  const phrase=await wallet.invoke("generate");
  mock.from=(await wallet.invoke("create",{answers:await backupAnswers(wallet,phrase),password})).accounts[0];
  const quote=await wallet.invoke("review",{to:recipient,amount:"0.01"});
  mock.uncertain=true;
  await assert.rejects(wallet.invoke("send",{id:quote.id,password}),/uncertain/);
  assert.equal(mock.sends,1);
  const restart=mock.open(dir);
  const state=await restart.invoke("unlock",{password});
  assert.equal(state.pending,mock.hash);
  await assert.rejects(restart.invoke("review",{to:recipient,amount:"0.01"}),/still pending/);
  mock.receipt={transactionHash:mock.hash,transactionIndex:"0x0",blockNumber:"0x12",blockHash:head,status:"0x0"};
  mock.nonce=1;
  assert.equal((await restart.invoke("review",{to:recipient,amount:"0.01"})).nonce,"1");
  assert.equal((await mock.open(dir).invoke("unlock",{password})).pending,null);
  assert.equal(mock.sends,1);
});

test("lost account file prevents submission and cannot silently reset account history",async t=>{
  const mock=sandbox();
  const dir=await folder(t);
  const store=mock.open(dir);
  const key=Wallet.createRandom();
  mock.from=key.address;
  await store.invoke("restore",{secret:key.privateKey,password});
  const profile=path.join(dir,"accounts-v1.json");
  const original=await fs.readFile(profile,"utf8");
  const quote=await store.invoke("review",{to:recipient,amount:"0.01"});
  await fs.rename(profile,profile+".interrupted.tmp");
  await assert.rejects(store.invoke("send",{id:quote.id,password}),/Nothing was submitted/);
  assert.equal(mock.sends,0);
  await assert.rejects(mock.open(dir).invoke("unlock",{password}),/account history/);
  await fs.writeFile(profile,'{"first":');
  await assert.rejects(mock.open(dir).invoke("unlock",{password}),/account history/);
  const changed=JSON.parse(original);
  changed.pending[0]=head;
  await fs.writeFile(profile,JSON.stringify(changed));
  await assert.rejects(mock.open(dir).invoke("unlock",{password}),/account history/);
  await fs.writeFile(profile,original);
  assert.equal((await mock.open(dir).invoke("unlock",{password})).accounts[0],mock.from);
  assert.equal(mock.sends,0);
});

test("interrupted setup resumes only from the matching backup and preserves pending transfers",async t=>{
  const dir=await folder(t);
  const mock=sandbox();
  const store=mock.open(dir);
  const phrase=await store.invoke("generate");
  await store.invoke("create",{answers:await backupAnswers(store,phrase),password});
  mock.from=(await store.invoke("add")).accounts[1];
  const quote=await store.invoke("review",{to:recipient,amount:"0.01"});
  const {hash}=await store.invoke("send",{id:quote.id,password});
  store.lock();
  const vault=path.join(dir,"wallet-v1.json");
  await fs.rename(vault,vault+".interrupted.tmp");
  const restart=mock.open(dir);
  await assert.rejects(restart.invoke("generate"),/Choose Restore/);
  await assert.rejects(restart.invoke("restore",{secret:Wallet.createRandom().privateKey,password}),/account history/);
  const recovered=await restart.invoke("restore",{secret:phrase,password});
  assert.equal(recovered.index,1);
  assert.equal(recovered.accounts[1],mock.from);
  assert.equal(recovered.pending,hash);
  await assert.rejects(restart.invoke("review",{to:recipient,amount:"0.01"}),/still pending/);
  assert.equal(mock.sends,1);
});

test("retry requires fresh approval, rechecks chain state and resubmits identical bytes only",async t=>{
  const dir=await folder(t);
  const mock=sandbox();
  const key=Wallet.createRandom();
  mock.from=key.address;
  const store=mock.open(dir);
  await store.invoke("restore",{secret:key.privateKey,password});
  const quote=await store.invoke("review",{to:recipient,amount:"0.01"});
  mock.uncertain=true;
  await assert.rejects(store.invoke("send",{id:quote.id,password}),/uncertain/);
  const {hash,raw}=mock;
  mock.uncertain=false;
  const restart=mock.open(dir);
  assert.equal((await restart.invoke("unlock",{password})).canRetry,true);
  const retry=()=>restart.invoke("retry",{password,hash});
  await assert.rejects(restart.invoke("retry",{password,hash:head}));
  await assert.rejects(restart.invoke("retry",{password:password+"x",hash}),/password/);
  mock.approve=false;
  await assert.rejects(retry(),/canceled/);
  assert.equal(mock.confirmed.retryHash,hash);
  mock.approve=true;
  mock.chain="0x1";
  await assert.rejects(retry(),/mainnet/);
  mock.chain="0xb2d4";
  mock.price="0xf";
  await assert.rejects(retry(),/fee cap/);
  mock.price="0xa";
  mock.onConfirm=()=>{mock.nonce=1;};
  await assert.rejects(retry(),/changed/);
  mock.onConfirm=undefined;
  mock.nonce=0;
  assert.equal(mock.sends,1);
  assert.equal((await retry()).hash,hash);
  assert.equal(mock.sends,2);
  assert.ok(mock.raw===raw);
  for (const file of await fs.readdir(dir)) {
    const saved=await fs.readFile(path.join(dir,file),"utf8");
    assert.ok(!saved.includes(raw.slice(2)) && !saved.includes(key.privateKey.slice(2)));
  }
  const profile=path.join(dir,"accounts-v1.json");
  const data=JSON.parse(await fs.readFile(profile,"utf8"));
  delete data.checksum;
  data.journal[0][0].amount="0.02";
  data.checksum=crypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");
  await fs.writeFile(profile,JSON.stringify(data));
  const damaged=mock.open(dir);
  await damaged.invoke("unlock",{password});
  await assert.rejects(damaged.invoke("retry",{password,hash}),/differs from the saved hash/);
  assert.equal(mock.sends,2);
});

test("reorg restores pending after inclusion or nonce replacement, without automatic retries",async t=>{
  const dir=await folder(t);
  const mock=sandbox();
  const store=mock.open(dir);
  const key=Wallet.createRandom();
  mock.from=key.address;
  await store.invoke("restore",{secret:key.privateKey,password});
  const payment={to:recipient,amount:"0.01"};
  const quote=await store.invoke("review",payment);
  const {hash}=await store.invoke("send",{id:quote.id,password});
  mock.nonce=1;
  mock.receipt={transactionHash:hash,transactionIndex:"0x0",blockNumber:"0x12",blockHash:head,status:"0x1"};
  assert.equal((await store.invoke("receipt",{hash})).status,"confirmed");
  const restart=mock.open(dir);
  assert.equal((await restart.invoke("unlock",{password})).pending,null);
  mock.receipt=null;
  mock.nonce=0;
  await assert.rejects(restart.invoke("review",payment),/still pending/);
  assert.equal((await restart.invoke("state")).pending,hash);
  mock.nonce=1;
  assert.deepEqual(await restart.invoke("receipt",{hash}),{status:"replaced",confirmations:"0"});
  assert.equal((await restart.invoke("state")).canRetry,false);
  assert.equal((await restart.invoke("review",payment)).nonce,"1");
  mock.nonce=0;
  await assert.rejects(restart.invoke("review",payment),/still pending/);
  mock.nonce=1;
  await assert.rejects(restart.invoke("retry",{hash,password}),/already used/);
  assert.equal(mock.sends,1);
});

test("two payments roll back, resume in nonce order across restarts and require separate approvals",async t=>{
  const dir=await folder(t);
  const mock=sandbox();
  const store=mock.open(dir);
  const key=Wallet.createRandom();
  mock.from=key.address;
  await store.invoke("restore",{secret:key.privateKey,password});
  const payment={to:recipient,amount:"0.01"};
  async function submit() {
    const {id}=await store.invoke("review",payment);
    return (await store.invoke("send",{id,password})).hash;
  }
  function include(hash,nonce) {
    mock.nonce=nonce+1;
    mock.receipt={transactionHash:hash,transactionIndex:"0x0",blockNumber:"0x12",blockHash:head,status:"0x1"};
  }
  const first=await submit();
  include(first,0);
  const second=await submit();
  assert.notEqual(first,second);
  mock.receipt=null;
  mock.nonce=0;
  await assert.rejects(store.invoke("retry",{password,hash:second}),/required payment changed/);
  assert.equal(mock.sends,2);
  const resumed=mock.open(dir);
  assert.equal((await resumed.invoke("unlock",{password})).pending,first);
  await assert.rejects(resumed.invoke("review",payment),/still pending/);
  await assert.rejects(resumed.invoke("retry",{password,hash:second}),/Select the saved/);
  assert.equal((await resumed.invoke("retry",{password,hash:first})).hash,first);
  assert.equal(mock.confirmed.retryHash,first);
  include(first,0);
  const receipt=await resumed.invoke("receipt",{hash:first});
  assert.equal(receipt.status,"confirmed");
  assert.equal(receipt.nextPending,second);
  assert.equal(mock.sends,3);
  const next=mock.open(dir);
  assert.equal((await next.invoke("unlock",{password})).pending,second);
  mock.receipt=null;
  assert.equal((await next.invoke("retry",{password,hash:second})).hash,second);
  assert.equal(mock.confirmed.retryHash,second);
  include(second,1);
  assert.equal((await next.invoke("receipt",{hash:second})).status,"confirmed");
  assert.equal((await next.invoke("state")).pending,null);
  mock.nonce=0;
  mock.receipt=null;
  await assert.rejects(next.invoke("review",payment),/still pending/);
  assert.equal((await next.invoke("state")).pending,first);
  assert.equal(mock.sends,4);
});

test("a nonce gap without the earlier payment cannot authorize a substitute",async t=>{
  const dir=await folder(t);
  const mock=sandbox();
  const store=mock.open(dir);
  const key=Wallet.createRandom();
  mock.from=key.address;
  await store.invoke("restore",{secret:key.privateKey,password});
  const payment={to:recipient,amount:"0.01"};
  mock.nonce=8;
  const {id}=await store.invoke("review",payment);
  const {hash}=await store.invoke("send",{id,password});
  mock.nonce=7;
  await assert.rejects(store.invoke("retry",{hash,password}),/Missing saved payment for nonce 7/);
  await assert.rejects(store.invoke("review",payment),/Missing saved payment for nonce 7/);
  assert.equal((await store.invoke("state")).pending,hash);
  assert.equal(mock.sends,1);
});
