# RasterChain Desktop

Manage XRC, run an archive node and explore RasterChain Mainnet from one app for Windows and Linux x64. NVIDIA GPU mining is optional and starts only when you confirm it.

[Downloads](https://github.com/RasterChain/Desktop/releases) · [Website](https://rasterchain.org) · [Explorer](https://explorer.rasterchain.org) · [Build from source](BUILD.md)

| Feature | What you can do |
| --- | --- |
| Wallet | Create or restore a local wallet, switch accounts and review XRC transfers before signing. |
| Node | Follow local height, estimated gap, head age and incoming and outgoing connections. |
| Node → Peers | Manage saved peers, official seeds and active connections. |
| Explorer | Look up blocks, included transactions and addresses on your own node. |
| Mining | Choose RasterPool or Solo, select NVIDIA devices and confirm the payout address and temperature cutoff. |

Desktop connects to RasterChain Mainnet and includes its own node and miner. You only need a [separate CLI download](https://github.com/RasterChain/RasterChain/releases) if you want to run it independently.

> **Evaluation build** · The packages are unsigned and independent wallet review is pending. Keep real funds out of evaluation builds.

## Install

Open [Desktop releases](https://github.com/RasterChain/Desktop/releases), find **Latest** and expand **Assets**. Download one package and the matching `SHA256SUMS` from that same release. In the names below, `<version>` stands for the release number without the leading `v`.

| Platform | File |
| --- | --- |
| Windows x64 installer | `RasterChain-Desktop-Setup-<version>-x64.exe` |
| Debian or Ubuntu x64 installer | `rasterchain-desktop_<version>_amd64.deb` |
| Windows x64 portable | `RasterChain-Desktop-windows-amd64.zip` |
| Linux x64 portable | `RasterChain-Desktop-linux-amd64.zip` |

Before installing, compare the SHA-256 hash of the downloaded file with its entry in `SHA256SUMS`. Use `Get-FileHash` in PowerShell or `sha256sum` on Linux followed by the actual filename. Stop if the hashes differ. Source code ZIPs are for developers.

- **Windows** — Open the verified installer, choose **Install**, then launch RasterChain from the Start menu.
- **Debian or Ubuntu** — In the download folder, type `sudo apt install ./rasterchain-desktop_` and press Tab to complete the filename. Confirm it matches your download before pressing Enter. Launch RasterChain as your regular user from the applications menu.
- **Portable** — Extract the entire ZIP into a fresh folder. Keep the resources folder beside the executable.

## Settings and locking

Lock the wallet from the balance card, Settings or the tray menu. Automatic locking defaults to five minutes. Choose 1, 2, 5, 10 or 15 minutes and optional lock on focus loss. Screen lock, suspend and hiding to the tray lock the wallet. Confirmation and import fields are masked by default. Select 12 words, 24 words or private key for recovery.

Background mode and launch at sign-in are off by default. A running node or miner continues in the tray until stopped. Use **Quit and stop client** to shut down. Startup never starts mining. Disable launch at sign-in before uninstalling. Portable versions do not register login startup.

## Updates

Installed versions check the official RasterChain/Desktop GitHub Releases feed at most once every 12 hours automatically, including failed attempts and restarts. Turn off automatic checks or use **Check now** under Updates. GitHub receives the update requests. No wallet details are included.

For a newer stable immutable release, Desktop downloads the matching installer and verifies the GitHub asset digests and SHA256SUMS. Select **Install update** and approve closing the app to lock the wallet, stop the client and open the installer. Finish the installation and reopen Desktop. Mining stays off. Keep your regular wallet backups.

Portable installations and releases without GitHub immutability use the official Releases page for manual installation.

If you previously installed a higher-numbered preview, quit Desktop, preserve the entire profile and confirm that you have an offline backup. Install this release manually. Debian may identify it as a downgrade. Never delete your profile to change versions.

### Automatic node and miner updates

Desktop also checks [CLI releases](https://github.com/RasterChain/RasterChain/releases) independently at most once every 12 hours automatically. Change this under **Updates → Node and miner CLI**. A previous Desktop auto-check opt-out is honored until you set a separate CLI preference.

Desktop accepts newer stable immutable releases with matching GitHub digests, SHA256SUMS and a compatible RasterChain-desktop-v1.json asset. A secure OS keyring is required for saved update records. Desktop keeps its original bundled client. If the check fails, the existing client stays selected. A damaged managed copy will not run. Stop the node or miner and choose **Use bundled CLI** for confirmed recovery.

A verified update applies the next time you explicitly start the node or miner. Running sessions continue on their current client. No mining or reporting starts automatically. Separate command-line installations are unaffected.

## Wallet and recovery

- Create a wallet and write the words down privately in order. Enter the three randomly requested words in the numbered boxes and set a local password of 12–128 characters. The password alone cannot restore the wallet.
- Restore accepts 12 or 24 English BIP-39 words without an extra passphrase, or one hexadecimal private key. A phrase derives accounts at `m/44'/60'/0'/0/i`. Add accounts in sequence to recover additional addresses. Compare the displayed address before using it. A single key restores one account only.
- Choose an account to copy its receiving address. Wallet reads and signed submissions use https://rpc.rasterchain.org/ independently of the local node. The service sees queried addresses and signed payments. History links share the selected public address or transaction hash with the web explorer.
- For a plain XRC transfer, review the network, sender, recipient, amount, nonce, maximum fee and maximum total. Enter the local password and verify the native confirmation before signing. Token, NFT and contract calls are outside this version.
- After an interruption, unlock the original profile and check the unresolved transfer. If several payments were affected by a chain reorganization, check each in nonce order. If no receipt appears, **Review resubmission** can resend the identical transaction after another password and confirmation. Never assume that a missing receipt means failure. Confirmations can reverse. A consumed nonce alone cannot identify the included payment.
- Lock when finished. By default the app locks on minimize, suspend, screen lock and after five minutes of inactivity.

The profile is normally under `%APPDATA%/RasterChain` on Windows and `~/.config/RasterChain` on Linux. Close Desktop before copying it. Preserve the entire `wallet-45780` folder together. It contains encrypted key material and readable account metadata and a recovery history of up to 256 transfers per account. A phrase restores accounts but cannot recover the local pending record. If the profile is damaged, keep the original, restore in a separate clean profile and check history before sending. Never share the folder or recovery material.

## Run your first node

1. Open **Node** or **Mining**. **Allow incoming peers** is on by default. Turn it off before starting for outbound-only operation. This shared setting persists.
2. Choose **Start node**. The local height appears when the embedded client responds. It may take time to catch up.
3. Check peer count and the estimated sync target. Zero peers means disconnected. A recent head alone cannot establish network consensus. Open **Explorer** to search local blocks, included transactions and addresses. **Logs** keeps the current session in memory and saves up to 64 lifecycle events across restarts.

When enabled, both modes listen on all IPv4 interfaces on TCP 30303. Peers need a reachable port to connect to you. Listening alone does not establish internet reachability. Desktop does not configure UPnP, port forwarding or firewall rules. If the port is busy, stop the conflicting service or disable incoming peers before starting.

**Peers** uses two official seeds by default. Your previous custom enode is retained with official seeds off. Use **Add peer** with a valid RasterChain enode and numeric IP address. Up to eight static peers fit, including both official seeds when enabled. The client can discover more peers and remember them between sessions. **Disconnect** asks the client to drop the connection and suppress redial. **Remove** also removes a manual peer from the saved list. Adding an enode explicitly allows it again. Under **Node → Peers → Share your node**, open the panel while listening to detect your public IPv4 address via https://api.ipify.org/ and copy the full public enode. The service sees the connection IP. Desktop sends no node key or wallet information. A VPN or proxy may change the detected address. The lookup does not verify incoming reachability. Use **Node details** to inspect the local head hash and RPC address.

The app uses a dedicated data folder and local RPC on port 18545. You can stop a running node from the Node tab. Quitting Desktop stops the client. With background mode enabled, closing the window keeps the client running in the tray.

## Exploring the chain

The built-in explorer reads your local node. Search by block number, block hash, transaction hash or address. Back or Escape returns to the previous result. Close details to return to recent blocks. Confirmations can reverse. Recent account activity is a bounded sample of up to eight blocks and sixteen transactions. For broader history, open the web explorer. That shares the selected public query with the explorer.

## Closing Desktop

Choose Quit to see **Closing safely**. Desktop waits for wallet operations, locks the wallet, cancels update checks and asks the client to exit. Mining and the local node share one process. Desktop waits for it to close even when shutdown takes longer than usual. Leave the window open until it finishes. Stop node uses the same shutdown signal but keeps Desktop open. If background mode is enabled, use the tray menu to quit.

Both update checks share GitHub’s request limit. If GitHub temporarily limits checks, the app shows the retry time in UTC. Both feeds remember the cooldown across restarts. Manual checks are available once the cooldown expires. Automatic retries also respect the 12-hour limit.

## Reading sync and mining status

A peer connection alone does not mean the node is synchronized. Compare the local height with the estimated target. If the node is behind and its height has not advanced for a minute, Desktop shows **No sync progress**. Check Logs and your peer connection. This observation does not stop the node or restart mining.

The Mining tab shows the live session time, connected peers, local and target heights, total and per-device hashrates, temperatures and the selected cutoff. A dash means the measurement is unavailable. Mining appears only after completed work is measured. These local measurements do not enable optional reporting. Older CLIs may lack live readings.

Dismiss a wallet alert with its × button or Escape. Dismissing a message never cancels a payment or clears its saved status.

## Start mining

You need an NVIDIA GPU, the vendor driver with OpenCL and working temperature readings. The first dataset requires about 2 GiB plus driver and application overhead.

1. If your node is running, choose **Stop node**. Mining runs its own node.
2. Open **Mining** and paste the public 0x receiving address from a wallet you control. You can also select **Use for mining** from the wallet.
3. **RasterPool** is selected by default. Participants share strong rewards according to eligible work. Select **Solo** to keep the full strong reward on blocks you win. Desktop remembers your selection. Confirm the reward mode before starting.
4. Choose **Detect devices**, select one or more GPUs and set the temperature cutoff. The maximum supported cutoff is 84 °C.
5. Choose **Start mining** and verify the recipient, mode, devices and sampled cutoff before confirming. The client waits for a synchronized peer and builds the dataset on first use. Check **Logs** for progress. A running process alone does not confirm accepted work.

**Optional reporting** is off by default. Check **Share mining statistics for this run** before starting and confirm in the native dialog. About once a minute, the miner sends aggregate attempts, expected and found strong results, mining mode, chain ID, reporting interval, sequence number and a random ID for this run to explorer.rasterchain.org. Figures are self-reported. No wallet address or device IDs are sent. The service sees your IP address. Stopping mining ends reporting. A new run requires a new selection. Reporting has no effect on rewards.

Mining history keeps the last 50 client sessions on this device, including the public payout address, mode, device count, cutoff and start and end times when available. A session does not prove work was accepted. View rewards opens the public explorer for that address. Clear history removes completed sessions only.

Use **Stop mining** to end the session. A stale initial temperature sample triggers one fresh query. If mining stops, check the named GPU and the reported fault, then explicitly restart after resolving it. Mining consumes electricity and generates heat. Hardware and installer behavior still need independent qualification.

## Troubleshooting

| Symptom | Next step |
| --- | --- |
| No local height | Check the logs, availability of port 18545 and your peer connection. |
| GPU detection unavailable | Install the NVIDIA driver, confirm that nvidia-smi works and reopen the app. |
| Mining stops | Check cooling, telemetry and the synchronized peer. Restart explicitly after resolving the cause. |
| The client cannot start | Reinstall the complete package. The launcher checks the bundled core against its recorded digest. |

Use Windows **Settings → Apps** or `sudo apt remove rasterchain-desktop` to uninstall. User data stays in the local profile.

[Build from source](BUILD.md) · [Explorer](https://explorer.rasterchain.org/) · [Mining guide](https://rasterchain.org/mining/)
