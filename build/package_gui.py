"""Build one RasterChain desktop ZIP from pinned local runtime binaries."""
import argparse
from hashlib import file_digest
import json
from pathlib import Path
import re
from shutil import copyfile, copyfileobj
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


BUILD = Path(__file__).resolve().parent
ROOT = BUILD.parent
ELECTRON = "45.8.3"
CORE_VERSION = "1.0.6"
BUDGET = 60_000_000
TARGETS = {
    "linux": (
        "RasterChain", "linux-x64",
        "f974e9194f5ca2b29900c46260f30c23700688479c62731bfe9f026769f3cf74",
        "274b637d90afc70e027efac2423161769b4ccc953c3af248d0287af6e6fe5d4c",
        15_235_112,
    ),
    "windows": (
        "RasterChain.exe", "win32-x64",
        "26d924faf699f054ad122fd18a1d32d64f08f1b501be6e3568f24bd2d2a3941c",
        "ecd177071a451c969516cc945187ea1c9dcd5c95804c852081e8d36a994c7600",
        15_701_282,
    ),
}
APP_FILES = ("app.js", "index.html", "manrope.woff2", "mark.svg", "preload.cjs", "style.css", "wallet-logo.svg", "wallet.js", "waves.svg")
LICENSES = ("COPYING", "COPYING.LESSER", "Core-Geth-NOTICE.txt", "Ethash-LICENSE.txt", "Manrope-OFL.txt")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def stage_runtime(runtime, stage, launcher):
    (stage / "resources").mkdir(parents=True)
    labels = {"electron.exe": launcher, "electron": launcher, "LICENSE": "Electron-LICENSE.txt"}
    with ZipFile(runtime) as archive:
        for entry in archive.infolist():
            name = entry.filename
            if entry.is_dir() or name in ("resources/default_app.asar", "version"):
                continue
            if name.startswith("locales/") and name != "locales/en-US.pak":
                continue
            require(all(part not in ("", ".", "..") for part in name.split("/")) and
                    not re.search(r"[:\\]|\.(?:pdb|map|wav|dSYM|ts|cpp|go|js|py)$", name, re.I),
                    "unexpected Electron archive entry")
            output = stage / labels.get(name, name)
            output.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(entry) as contents, output.open("xb") as dest:
                copyfileobj(contents, dest)


def build(platform, binary, runtime, output):
    launcher, electron_target, core_sha, electron_sha, headless_zip_bytes = TARGETS[platform]
    require(digest(binary) == core_sha, f"expected the supervised {platform} GPU core")
    require(digest(runtime) == electron_sha, f"expected electron-v{ELECTRON}-{electron_target}.zip")
    output.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output, prefix="rasterchain-package-") as scratch:
        work = Path(scratch)
        stage = work / "RasterChain"
        stage_runtime(runtime, stage, launcher)
        core = "resources/rasterchain-core" + Path(launcher).suffix
        copyfile(binary, stage / core)
        require(digest(stage / core) == core_sha, "core changed during packaging")

        source = work / "app"
        source.mkdir()
        for name in APP_FILES:
            copyfile(ROOT / "app" / name, source / name)
        metadata = json.loads((ROOT / "app/package.json").read_bytes())
        require(metadata.get("main") == "main.cjs", "unexpected app entry point")
        require(metadata.get("coreVersion") == CORE_VERSION, "wrong bundled core version")
        metadata["coreSha256"] = core_sha
        (source / "package.json").write_text(json.dumps(metadata) + "\n", encoding="utf-8")
        subprocess.run(["node", str(BUILD / "bundle.mjs"), str(stage), platform, str(source)], check=True)

        notices = []
        lock = json.loads((ROOT / "app/package-lock.json").read_bytes())
        for key, record in lock["packages"].items():
            if not key or record.get("dev"):
                continue
            folder = (ROOT / "app" / key).resolve()
            require(folder.is_relative_to((ROOT / "app/node_modules").resolve()), "invalid dependency path")
            notices.append(f"{key} {record['version']} ({record.get('license', '')})")
            documents = [p for p in folder.iterdir() if p.is_file() and
                         p.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE"))]
            require(documents, "missing license for " + key)
            notices.extend(p.read_text(encoding="utf8") for p in sorted(documents))
        (stage / "Wallet-Dependencies.txt").write_text("\n\n".join(notices), encoding="utf8")
        for name in LICENSES:
            copyfile(ROOT / "licenses" / name, stage / name)
        files = {path.relative_to(stage).as_posix(): path for path in stage.rglob("*") if path.is_file()}
        require({launcher, core, "resources/app.asar", "resources/mark.png", "locales/en-US.pak",
                 "Electron-LICENSE.txt", "LICENSES.chromium.html"}.issubset(files), "missing desktop payload")

        stem = f"RasterChain-Desktop-{platform}-amd64"
        package = work / f"{stem}.zip"
        executables = {launcher, core, "chrome-sandbox", "chrome_crashpad_handler"}
        with ZipFile(package, "w") as archive:
            for name, path in sorted(files.items()):
                entry = ZipInfo("RasterChain/" + name)
                entry.create_system = 3
                entry.external_attr = (0o100755 if name in executables else 0o100644) << 16
                entry.compress_type = ZIP_DEFLATED
                entry.compress_level = 9
                with path.open("rb") as contents, archive.open(entry, "w") as dest:
                    copyfileobj(contents, dest)

        size = package.stat().st_size
        checksum = digest(package)
        sha_file = work / f"{stem}.zip.sha256"
        sha_file.write_text(f"{checksum}  {package.name}\n", encoding="utf-8", newline="\n")
        sizes = [{"name": name, "bytes": path.stat().st_size} for name, path in sorted(files.items())]
        total = sum(item["bytes"] for item in sizes)
        report = work / f"{stem}.size.json"
        report.write_text(json.dumps({
            "platform": platform + "-amd64", "appVersion": metadata["version"], "coreVersion": CORE_VERSION,
            "coreSha256": core_sha, "electronVersion": ELECTRON, "zipBytes": size, "zipSha256": checksum,
            "totalBytes": total, "budgetBytes": BUDGET, "overBudget": total > BUDGET,
            "budgetNote": "The Electron runtime includes the desktop renderer.",
            "headlessZipBytes": headless_zip_bytes, "zipChangeFromHeadless": size - headless_zip_bytes,
            "largestFiles": sorted(sizes, key=lambda item: -item["bytes"])[:20],
        }, indent=2) + "\n", encoding="utf-8")
        for file in (package, sha_file, report):
            file.replace(output / file.name)
    if total > BUDGET:
        print(f"Unpacked package uses {total:,} bytes (budget {BUDGET:,}). See the size report.")
    print(f"{package.name} {checksum}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=TARGETS)
    parser.add_argument("core", type=Path, help="extracted GPU release executable")
    parser.add_argument("electron_zip", type=Path, help="local matching Electron runtime ZIP")
    parser.add_argument("output", type=Path, help="directory for the finished package")
    args = parser.parse_args()
    build(args.platform, args.core.resolve(), args.electron_zip.resolve(), args.output.resolve())
