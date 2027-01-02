"""Create per-user Windows setup and Debian packages from desktop release ZIPs."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from release_manifest import archive_still_matches, audit_release


def unpack(source, dest):
    with ZipFile(source) as archive:
        for item in archive.infolist():
            path = PurePosixPath(item.filename)
            if path.parts[:1] != ("RasterChain",) or ".." in path.parts or not re.fullmatch(r"[A-Za-z0-9_./ -]+", item.filename):
                raise ValueError("Unexpected desktop archive path")
            if item.is_dir():
                continue
            output = dest.joinpath(*path.parts[1:])
            output.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(item) as reader, output.open("xb") as writer:
                shutil.copyfileobj(reader, writer)
            output.chmod(0o755 if item.external_attr >> 16 & 0o111 else 0o644)


def windows(work, output):
    root = work / "windows"
    setup = work / "RasterChain-Desktop-Setup-1.0.8-x64.exe"
    subprocess.run(["convert", str(root/"resources/mark.png"), "-define",
                    "icon:auto-resize=256,128,64,48,32,16", str(work/"mark.ico")], check=True)
    remove = []
    for path in sorted(root.rglob("*"), key=lambda p: len(p.parts), reverse=True):
        command = "RMDir" if path.is_dir() else "Delete"
        relative = str(path.relative_to(root)).replace("/", chr(92))
        remove.append(f'  {command} "$INSTDIR\\{relative}"')
    (work/"uninstall.nsh").write_text("\n".join(remove)+"\n", encoding="utf8")
    installer = Path(__file__).with_name("windows.nsi")
    shutil.copyfile(installer, work/"windows.nsi")
    subprocess.run(["makensis", "-V2", "windows.nsi"], cwd=work, check=True)
    setup.replace(output / setup.name)


def debian(work, output):
    root = work / "debian"
    app = root / "opt/rasterchain-desktop"
    app.parent.mkdir(parents=True, exist_ok=True)
    (work / "linux").rename(app)
    (root / "DEBIAN").mkdir()
    size = sum(f.stat().st_size for f in app.rglob("*") if f.is_file())
    (root / "DEBIAN/control").write_text(f"""Package: rasterchain-desktop
Version: 1.0.8
Architecture: amd64
Maintainer: RasterChain Project
Section: net
Priority: optional
Installed-Size: {(size + 1023) // 1024}
Depends: libgtk-3-0 | libgtk-3-0t64, libnss3, libxss1, libgbm1, libasound2 | libasound2t64, libatk-bridge2.0-0 | libatk-bridge2.0-0t64, libdrm2, libxkbcommon0, libx11-xcb1, libxcomposite1, libxdamage1, libxfixes3, libxrandr2, libnspr4, libcups2 | libcups2t64, ocl-icd-libopencl1 | libopencl1
Homepage: https://rasterchain.org/
Description: RasterChain wallet, archive node, explorer and GPU miner
 Manage local accounts, review XRC payments, browse blocks and monitor your node.
""", encoding="utf8")
    entries = root/"usr/share/applications"
    entries.mkdir(parents=True)
    (entries/"rasterchain-desktop.desktop").write_text("""[Desktop Entry]
Type=Application
Name=RasterChain
Comment=Manage XRC, explore blocks and run a node or miner
Exec=/opt/rasterchain-desktop/RasterChain
Icon=/opt/rasterchain-desktop/resources/mark.png
Categories=Network;
Terminal=false
StartupNotify=true
""", encoding="utf8")
    for directory in [root, *root.rglob("*")]:
        if directory.is_dir():
            directory.chmod(0o755)
    for f in (root/"DEBIAN/control", entries/"rasterchain-desktop.desktop"):
        f.chmod(0o644)
    package = work/"rasterchain-desktop_1.0.8_amd64.deb"
    subprocess.run(["dpkg-deb", "--root-owner-group", "-Zxz", "-z3", "--build", str(root), str(package)], check=True)
    package.replace(output/package.name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archives", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--commit", required=True, help="Full reviewed Git commit ID")
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", args.commit):
        parser.error("--commit must be a full Git commit ID")
    output = args.output.resolve()
    version = json.loads((Path(__file__).resolve().parents[1] / "app/package.json").read_text(encoding="utf-8"))["version"]
    report = audit_release(output, version, args.commit)
    if not report["passed"]:
        raise SystemExit(1)
    names = [f"RasterChain-Desktop-Setup-{version}-x64.exe",
             f"rasterchain-desktop_{version}_amd64.deb", "SHA256SUMS-installers"]
    if any((output / name).exists() or (output / name).is_symlink() for name in [*names, "SHA256SUMS"]):
        parser.error("use staging without installers or checksum manifests")
    checksums = []
    with TemporaryDirectory(dir=output) as temporary:
        staging = Path(temporary)
        for platform, package in (("windows", windows), ("linux", debian)):
            with TemporaryDirectory(dir=staging) as tmp:
                work = Path(tmp)
                unpack(args.archives / f"RasterChain-Desktop-{platform}-amd64.zip", work / platform)
                package(work, staging)
        for name in names[:2]:
            with (staging / name).open("rb") as stream:
                checksums.append(f"{hashlib.file_digest(stream, 'sha256').hexdigest()}  {name}")
        if not archive_still_matches(output, report):
            raise SystemExit("Source ZIP changed during packaging.")
        (staging / names[2]).write_text("\n".join(checksums) + "\n", encoding="utf-8")
        for name in names:
            (staging / name).replace(output / name)
    print("\n".join(checksums))


if __name__ == "__main__":
    main()
