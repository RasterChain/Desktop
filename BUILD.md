# Build RasterChain Desktop

Use Python 3.13 or 3.14 and Node.js 24 with npm on Windows or Linux. The build can target Windows x64 or Linux x64. It packages the GUI with the desktop-supervised GPU client executable and Electron 45.8.3. Linux also needs Chromium's system libraries to render the app icon.

## Install the build dependencies

Run from the repository root.

```sh
npm ci --prefix app --ignore-scripts --no-audit --no-fund
npm ci --prefix build --ignore-scripts --no-audit --no-fund
npm install --prefix build/browser --package-lock=false --ignore-scripts --no-audit --no-fund
npm exec --prefix build/browser -- playwright install chromium
```

On Linux, use `playwright install-deps chromium` through the same npm command if Chromium reports missing system libraries and you administer the build machine.

## Offline checks

Run `node --test tests/wallet.cjs tests/*.test.cjs tests/ui.cjs` on Linux with Chromium at /usr/bin/chromium. Use a disposable profile and CPU only. The fixtures use synthetic inputs and simulated network responses. They never require an actual payment or GPU.

## Prepare the package inputs

Use the GPU executable from the [v1.0.7 node release](https://github.com/RasterChain/RasterChain/releases/tag/v1.0.7). This version supports the desktop shutdown pipe and GPU temperature diagnostics. The Desktop and command-line clients are versioned independently. Use the exact core hashes pinned in the packaging script. You can also extract the matching core from the official Desktop ZIP under `resources/rasterchain-core` (Linux) or `resources/rasterchain-core.exe` (Windows). Copy it to the input path shown below.

Keep the [Electron 45.8.3 archive](https://github.com/electron/electron/releases/tag/v45.8.3) compressed. The packager requires the pinned platform-specific SHA-256 values in `build/package_gui.py`.

## Package

Replace the input paths with your local files. Use `python3.14` if your Python installation uses that command.

```sh
python build/package_gui.py windows "inputs/windows/RasterChain.exe" "inputs/electron-v45.8.3-win32-x64.zip" dist
python build/package_gui.py linux "inputs/linux/RasterChain" "inputs/electron-v45.8.3-linux-x64.zip" dist
```

Each command produces a ZIP, a SHA-256 file, and a size report. Extract the whole ZIP. On Windows open `RasterChain.exe`. On Linux extract with `unzip` to preserve executable modes and run `./RasterChain` as a regular user from the extracted folder. Keep the archive's files together.

## Create installable packages

On a Linux build host, install NSIS 3, ImageMagick with the `convert` command, and dpkg. First build both portable ZIP packages. Use the audited release command in the next section for an unsigned release. To package installers for signing, place the source ZIP in the staging directory and run the installer command with the full reviewed commit.

```sh
python build/installers.py staging staging --commit "$COMMIT"
```

The Windows setup installs for the current user. The Debian package installs into `/opt/rasterchain-desktop` and registers an application menu entry. Both installers keep user data separate from program files. The resulting checksums are recorded in `SHA256SUMS-installers`.

Run `python3 tests/packages.py` on Linux after building both installers. The check compares the extracted Debian payload to the Linux ZIP and exercises each packaged launcher with simulated Electron, process and network interfaces. The Windows installer still requires native installation, upgrade and removal tests.

For interruption and lifecycle tests, set `CANDIDATE` to the absolute source directory and run `node --test tests/crash.cjs tests/lifecycle.cjs`. Set `APP_ASAR` to each extracted resources/app.asar to check the packaged launcher. Use only disposable profiles. Launch each actual build on its target OS to verify startup and navigation. A simulated IPC test cannot establish that the window loads.

## Audit the source archive and generate release checksums

For an unsigned build, use a fresh staging directory containing only the two portable ZIPs before adding the source ZIP. The command rejects existing installers and checksum manifests. Archive the exact reviewed commit. Set VERSION and COMMIT to the release version and commit in your shell, respectively.

```sh
git archive --format=zip --prefix="Desktop-v${VERSION}/" --output="staging/Desktop-source-v${VERSION}.zip" "$COMMIT"
python build/release_manifest.py staging "$VERSION" --commit "$COMMIT" --build-installers
```

For an unsigned release, the command audits the ZIP before building both installers and writes SHA256SUMS after packaging. It verifies provenance by regenerating the archive from the reviewed commit and comparing the SHA-256. Run both Git archive commands with the same Git installation and archive configuration. The audit scans member names and text, checks the archive version, and records its SHA-256, scanned members, reviewed binary exceptions and any findings in source-archive-audit.json. Keep the JSON with release evidence outside the upload folder. An audit failure prevents checksum generation. If a finding is valid, fix the source in a reviewed commit, regenerate the archive and run the check again. Review false positives in the audit rules. The tool never edits the archive or filters content out of it.

Use `--audit-only` to check the source ZIP before packaging. Run `python -m unittest discover -s tests -p test_release_manifest.py` for the audit fixtures. The audit uses specific patterns for private process notes and local workspace references. Review the source diff and archive contents before release. Both installer and manifest commands run the audit from the source ZIP and reviewed commit. A saved report cannot substitute for this check. GitHub does not run the local commands. Manual builds and uploads by users with GitHub release permissions can bypass the local gate.

## GitHub updates

Publish to RasterChain/Desktop with a stable vX.Y.Z tag. Enable release immutability first. Prepare a draft, attach both installers, both portable archives, the source ZIP and SHA256SUMS, then publish only after approval. Use the exact package filenames generated by the build. For signed builds, use the audited installer command above, sign the installers separately, then place the signed installers, both portable ZIPs and the source ZIP in a fresh staging directory. Run the command above without `--build-installers` to audit the archive and hash the signed installers without rebuilding them. Compare the source ZIP digest GitHub reports after upload with the digest in source-archive-audit.json before publishing. Verify GitHub reports the release as immutable with digests for the assets. The updater trusts the official GitHub account and TLS. Code signing remains an independent gate.

## Independent node and miner updates

Use an immutable stable CLI release with tag vX.Y.Z in RasterChain/RasterChain. Include RasterChain-desktop-v1.json and the two platform ZIPs in SHA256SUMS. The marker must specify schema 1, chainId 45780, the exact numeric version without v, and a platforms map with linux-amd64 and windows-amd64. Each entry has bytes and lowercase sha256 for the raw executable. The uncompressed files must match those fields. Only mark releases with compatible data, parent-pipe, node, mining, reporting and local RPC behavior. The Desktop repository does not publish CLI releases.
