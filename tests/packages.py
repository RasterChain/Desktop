"""Offline verification of the private Desktop candidate on its Linux build host."""
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import zipfile
import os

root = Path(__file__).resolve().parents[1]
dist = root / "dist"
version = json.loads((root / "app/package.json").read_text())["version"]
nsis = (root / "build/windows.nsi").read_text()
assert "RMDir /r" not in nsis and "wallet-45780" not in nsis and "chain-45780" not in nsis
assert 'InstallDir "$LOCALAPPDATA\\Programs\\RasterChain"' in nsis

for platform in ("linux", "windows"):
    stem = f"RasterChain-Desktop-{platform}-amd64"
    report = json.loads((dist / f"{stem}.size.json").read_text())
    assert report["appVersion"] == version and report["coreVersion"] == "1.0.7"
    assert len(report["largestFiles"]) == 20
    with (dist / f"{stem}.zip").open("rb") as stream:
        assert hashlib.file_digest(stream,"sha256").hexdigest() == report["zipSha256"]
    with zipfile.ZipFile(dist / f"{stem}.zip") as archive, tempfile.TemporaryDirectory() as tmp:
        core = "RasterChain/resources/rasterchain-core" + (".exe" if platform == "windows" else "")
        assert hashlib.sha256(archive.read(core)).hexdigest() == report["coreSha256"]
        assert all(item.startswith("RasterChain/") and ".." not in Path(item).parts for item in archive.namelist())
        asar = Path(tmp) / "app.asar"
        asar.write_bytes(archive.read("RasterChain/resources/app.asar"))
        subprocess.run(["node","--test","tests/launcher.test.cjs"], cwd=root, check=True,
                       env={**os.environ, "APP_ASAR":str(asar)})
        if platform == "linux":
            deb = dist / f"rasterchain-desktop_{version}_amd64.deb"
            subprocess.run(["dpkg-deb","-x",str(deb),tmp],check=True)
            app = Path(tmp) / "opt/rasterchain-desktop"
            for item in archive.namelist():
                file = app / item.removeprefix("RasterChain/")
                assert file.is_file() and file.read_bytes() == archive.read(item), item
            assert os.access(app / "RasterChain",os.X_OK)
            assert os.access(app / "resources/rasterchain-core",os.X_OK)
            assert {p.name for p in Path(tmp).iterdir()} == {"app.asar","opt","usr"}
        else:
            setup = dist / f"RasterChain-Desktop-Setup-{version}-x64.exe"
            with setup.open("rb") as exe:
                assert exe.read(2) == b"MZ"
    print(platform, "payload and launcher checks passed")
