"use strict";

const {contextBridge, ipcRenderer} = require("electron");

// A sandboxed preload cannot import app modules. Only expose known messages
// from the originating handler. Never forward a native error, cause or stack.
const messages = text => new Set(text.split("\n"));
const allowed = {
  wallet: messages(`Unable to open the wallet file. Check your user profile.
Use a password of 12 to 1024 characters.
Invalid wallet backup.
Check the English recovery phrase or private key.
Create or restore your wallet first.
Incorrect password or damaged wallet file.
Wallet locked. Unlock it again.
Unlock the wallet first.
Cannot read account history. Preserve both wallet files. Restore the matching backup in a clean profile and check past transfers before sending.
Account history changed. Lock the wallet and unlock it again.
Account history storage limit reached. Preserve both wallet files.
A wallet already exists on this installation.
Account history already exists. Choose Restore with your original backup to resume setup.
Backup confirmation expired. Start wallet setup again.
The requested words did not match. Check your backup and try again.
No additional accounts are available.
Select a valid account.
Cannot verify account nonce. Check the receipt again.
This older wallet has only a transaction hash. Check its receipt and wait for inclusion. Do not resend.
Previous transfer is still pending. Check its hash before sending again.
The previous transfer changed. Check its receipt again.
Select the saved pending transfer before retrying.
This nonce was already used. Check the receipt and account history.
The required payment changed. Check the displayed hash before retrying.
Review the transfer again.
Wallet has changed. Lock and unlock again.
Transfer canceled.
Another wallet action is in progress.
Submission uncertain. Check the transaction hash before retrying.
Wallet operation failed. Check the wallet and network status.
RasterChain RPC unavailable or returned an invalid response.
The network or account changed. Review the transfer again.
Use a valid, non-reserved XRC account address.
Enter a positive XRC amount with up to 18 decimal places.
Unexpected RasterChain genesis.
Expected RasterChain mainnet 45780.
Only plain XRC account transfers are supported.
Unsupported account nonce.
Network fee outside the wallet limit.
Choose a different recipient.
Account nonce changed. Check account history before retrying.
The original fee cap cannot be used now. Check the receipt again later.
Insufficient XRC for the amount and maximum fee.
Could not sign the reviewed XRC transfer locally.
The signed transfer differs from the saved hash. Nothing was submitted.
Could not save the transaction hash. Nothing was submitted.
Submission is uncertain. Check the saved transaction hash before sending again.`),
  peer: messages(`Use a RasterChain enode with a numeric IP and port.
Invalid peer public key. Check the enode address in Node → Peers.
Each peer must have a different public key.
Each peer must have a different IP and port combination.
You cannot add this node as its own peer.
Remove the archive address and turn on official seeds to use that peer.
Could not detect a public IPv4 address.
Choose up to eight peers including official seeds.
Enable incoming connections or add a peer before starting.
Peer controls are unavailable. Wait for the local node or restart it.`),
  start: messages(`Select a valid NVIDIA GPU UUID.
Choose node or miner.
Invalid peer.
Use a RasterChain enode with a numeric IP and port.
Invalid peer public key. Check the enode address in Node → Peers.
Each peer must have a different public key.
Each peer must have a different IP and port combination.
You cannot add this node as its own peer.
Remove the archive address and turn on official seeds to use that peer.
Could not detect a public IPv4 address.
Choose up to eight peers including official seeds.
Enable incoming connections or add a peer before starting.
Peer controls are unavailable. Wait for the local node or restart it.
Enter a nonzero public payout address beginning with 0x.
Select one or more GPUs.
Each GPU can only be selected once.
Use a cutoff from 2 to 84°C and choose solo or pool.
Finish the mining confirmation first.
Stop the current client first.
Check the payout address capitalization and checksum.`),
  devices: messages(`A device scan is already running.
NVIDIA device detection timed out. Wait a moment and retry.
nvidia-smi was not found. Check the NVIDIA driver installation.
Windows or Linux denied access to nvidia-smi.
The NVIDIA driver could not initialize NVML. Restart Desktop and check the driver if this continues.
NVIDIA inventory failed. Check the driver and retry.
The NVIDIA device list could not be verified.`),
  lookup: messages(`Start your local node to explore blocks.
Wait for the current search to finish.
Invalid data from the local RasterChain node.
The local chain changed. Refresh this result.
Check the address and its capitalization.
Unexpected RasterChain genesis.
Local node request failed. Check Node and try again.
Expected RasterChain mainnet 45780 and its genesis block.
Block unavailable on this node. Check the local height.
No matching block or included transaction on this node. Check synchronization.
Enter a block height, block hash, transaction hash or 0x address.`),
  settings: messages(`The system tray is unavailable in this session.
Could not create the system tray icon. Desktop will stay visible.
Invalid preference.
Could not save Desktop preferences.
Choose a valid lock time.
Choose whether to start Desktop at login.
Startup requires an installed copy of RasterChain Desktop.
Windows did not apply the change. Check Startup apps in Windows Settings.
An existing startup entry was left unchanged. Check your desktop session settings.`),
  cliUpdate: messages(`Wait for the current check to finish.
Stop the current client first.`),
  updates: messages(`Update verification failed.
Wait for the current check to finish.`)
};

const fallback = {
  start: "Could not start the client. Check Node and Logs.",
  stop: "Could not confirm shutdown. Check Node and Logs before restarting.",
  status: "Could not refresh the client status.",
  wallet: "Wallet operation failed. Check the wallet and network status.",
  lookup: "Local node request failed. Check Node and try again.",
  devices: "NVIDIA inventory failed. Check the driver and retry.",
  settings: "Could not apply Desktop settings.",
  cliUpdate:"Could not manage the CLI. Check the system keyring and try again.",
  updates: "Could not complete the update request.",
  explorer: "Could not open the explorer."
};

function safeMessage(channel, error, action) {
  let text;
  try { text = typeof error === "string" ? error : error?.message; } catch {}
  if (typeof text === "string" && text.length <= 512 && !/[\x00-\x1f\x7f\u2028\u2029]/.test(text)) {
    const prefix = "Error invoking remote method 'raster:" + channel + "': ";
    if (text.startsWith(prefix)) text = text.slice(prefix.length);
    if (text.startsWith("Error: ")) text = text.slice(7);
    if (text === "Update in progress." || allowed[channel]?.has(text)) return text;
    if (channel === "wallet") {
      const match = /^Missing saved payment for nonce (0|[1-9]\d{0,15})\. Check account history and restore the original payment record or wait for inclusion\. Do not resend a different payment\.$/.exec(text);
      if (match && Number.isSafeInteger(Number(match[1]))) return text;
    }
    if (channel === "devices" && /^NVIDIA inventory failed \(exit -?\d{1,10}\)\. Check the driver and retry\.$/.test(text)) return text;
  }
  if (channel === "wallet" && (action === "send" || action === "retry")) {
    return "Submission uncertain. Check the transaction hash before retrying.";
  }
  return fallback[channel] || "Desktop could not complete this request.";
}

async function invoke(channel,...args) {
  try { return await ipcRenderer.invoke("raster:" + channel,...args); }
  catch (error) {
    const safe = new Error(safeMessage(channel,error,channel === "wallet" ? args[0].action : undefined));
    safe.stack = "Error: " + safe.message;
    throw safe;
  }
}

contextBridge.exposeInMainWorld("raster", Object.freeze({
  wallet: (action, input = {}) => invoke("wallet", {action, input}),
  onClosing: callback => { ipcRenderer.on("raster:closing", (_event,state) => callback(state)); },
  onLock: callback => { ipcRenderer.on("raster:locked", () => callback()); },
  status: () => invoke("status"),
  peer: request => invoke("peer",request),
  start: options => invoke("start", options),
  stop: () => invoke("stop"),
  devices: () => invoke("devices"),
  lookup: query => invoke("lookup", query),
  settings: (action,value) => invoke("settings",{action,value}),
  cliUpdate: action => invoke("cliUpdate",action),
  updates: action => invoke("updates", action),
  sessions: action => invoke("sessions",action),
  openExplorer: target => target ? invoke("explorer",target) : invoke("explorer")
}));

// Count real foreground input, never RPC polling or synthetic events.
let lastInput = -Infinity;
window.addEventListener("pointerdown",event=>{
  if (!event.isTrusted || performance.now()-lastInput<500) return;
  lastInput=performance.now();
  invoke("activity").catch(()=>{});
},true);
