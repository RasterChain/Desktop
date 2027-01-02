"""Create per-user Windows setup and Debian packages from desktop release ZIPs."""
import argparse
import hashlib
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile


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
    setup = work / "RasterChain-Desktop-Setup-1.0.7-x64.exe"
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
Version: 1.0.7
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
    package = work/"rasterchain-desktop_1.0.7_amd64.deb"
    subprocess.run(["dpkg-deb", "--root-owner-group", "-Zxz", "-z3", "--build", str(root), str(package)], check=True)
    package.replace(output/package.name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archives", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    for platform, package in (("windows", windows), ("linux", debian)):
        with TemporaryDirectory(dir=output) as tmp:
            work = Path(tmp)
            unpack(args.archives/f"RasterChain-Desktop-{platform}-amd64.zip", work/platform)
            package(work, output)
    checksums = []
    for name in ("RasterChain-Desktop-Setup-1.0.7-x64.exe", "rasterchain-desktop_1.0.7_amd64.deb"):
        with (output/name).open("rb") as f:
            checksums.append(hashlib.file_digest(f, "sha256").hexdigest()+"  "+name)
    (output/"SHA256SUMS-installers").write_text("\n".join(checksums)+"\n", encoding="utf8")
    print("\n".join(checksums))


if __name__ == "__main__":
    main()
