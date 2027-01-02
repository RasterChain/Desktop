import hashlib
import json
from pathlib import Path
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "build" / "release_manifest.py"


class ReleaseManifestTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.source = self.folder / "Desktop-source-v1.2.3.zip"
        self.prefix = "Desktop-v1.2.3/"
        self.manifest = self.folder / "SHA256SUMS"
        self.report = self.folder / "source-archive-audit.json"
        self.repository = self.folder / "repository"
        (self.repository / "build").mkdir(parents=True)
        self.script = self.repository / "build" / SCRIPT.name
        self.script.write_bytes(SCRIPT.read_bytes())
        self.installer = self.script.with_name("installers.py")
        self.installer.write_bytes(SCRIPT.with_name("installers.py").read_bytes())
        self.stub = self.script.with_name("fixture_install.py")
        self.stub.write_text("""
import installers
from pathlib import Path
import sys

mode = sys.argv.pop(1)
folder = Path(sys.argv[2])

def fake_package(_, output):
    for name in ("RasterChain-Desktop-Setup-1.2.3-x64.exe", "rasterchain-desktop_1.2.3_amd64.deb"):
        (output / name).write_bytes(b"fixture")
    if mode == "swap":
        (folder / "Desktop-source-v1.2.3.zip").write_bytes(b"substituted")
    if mode in ("swap", "report-only"):
        (folder / "source-archive-audit.json").write_text('{"passed": true}')
installers.unpack = lambda *_: None
installers.windows = installers.debian = fake_package
installers.main()
""", encoding="utf-8")
        self.commit = "0" * 40
        for name in ("RasterChain-Desktop-Setup-1.2.3-x64.exe",
                     "rasterchain-desktop_1.2.3_amd64.deb",
                     "RasterChain-Desktop-linux-amd64.zip",
                     "RasterChain-Desktop-windows-amd64.zip"):
            (self.folder / name).write_text(name, encoding="utf-8")

    def archive(self, members, version="1.2.3"):
        with ZipFile(self.source, "w") as zipped:
            zipped.writestr(self.prefix + "app/package.json", json.dumps({"version": version}))
            for name, data in members:
                if isinstance(name, str):
                    name = self.prefix + name
                zipped.writestr(name, data)

    def set_reviewed_commit(self):
        with ZipFile(self.source) as zipped:
            for member in zipped.namelist():
                destination = self.repository / member.removeprefix(self.prefix)
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_bytes(zipped.read(member))
        def git(*args):
            return subprocess.check_output(["git", *args], cwd=self.repository)
        git("init", "--quiet")
        git("add", "app", "README.md", "tests")
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
            "commit", "--quiet", "-m", "Release fixture")
        self.commit = git("rev-parse", "HEAD").decode().strip()
        self.source.write_bytes(git("archive", "--format=zip", f"--prefix={self.prefix}", self.commit))

    def invoke(self, *flags):
        return subprocess.run([sys.executable, self.script, self.folder, "1.2.3", "--commit", self.commit, *flags],
                              capture_output=True, text=True, check=False)

    def test_clean_archive_generates_exact_hash_and_reports_coverage(self):
        font = (ROOT / "app" / "manrope.woff2").read_bytes()
        self.archive([("README.md", "Build with Python. See https://github.com/RasterChain/Desktop."),
                      ("app/manrope.woff2", font),
                      ("tests/os.cjs", r'C:\\Windows; C:\\Users\\Example User\\AppData')])
        self.set_reviewed_commit()
        original = self.source.read_bytes()
        self.assertEqual(self.invoke("--audit-only").returncode, 0)
        self.assertFalse(self.manifest.exists())
        self.assertEqual(self.invoke().returncode, 0)
        report = json.loads(self.report.read_text())
        self.assertEqual(report["sha256"], hashlib.sha256(original).hexdigest())
        self.assertTrue(report["commit_archive_matches"])
        self.assertEqual(len(report["text_members"]), 3)
        self.assertEqual(report["reviewed_binary_members"], [self.prefix + "app/manrope.woff2"])
        lines = self.manifest.read_text().splitlines()
        self.assertEqual(len(lines), 5)
        for line in lines:
            checksum, name = line.split("  ")
            self.assertEqual(checksum, hashlib.sha256((self.folder / name).read_bytes()).hexdigest())
        self.assertEqual(self.source.read_bytes(), original)

    def test_internal_references_block_manifest_without_rewriting_source(self):
        self.archive([("." + "cod" + "ex/settings.json", "{}"),
                      ("docs.md", "Heading\n" + "Cod" + "ex Cloud handoff"),
                      ("settings.cjs", r"D:\\Raster" + "Chain\\\\" + r".ou" + r"t\\review"),
                      ("utf16.txt", ("/work" + "space/private").encode("utf-16"))])
        original = self.source.read_bytes()
        self.assertEqual(self.invoke().returncode, 1)
        report = json.loads(self.report.read_text())
        self.assertEqual({f["rule"] for f in report["findings"]},
                         {"local-tool-state", "private-process", "private-workspace"})
        self.assertIn(2, {f["line"] for f in report["findings"]})
        self.assertFalse(self.manifest.exists())
        self.assertEqual(self.source.read_bytes(), original)

    def test_private_process_references_fail(self):
        examples = [
            ("Use the dedicated Linux "
             "Cloud workspace"),
            "Code" + "x thread for approval",
            "ChatGP" + "T handoff for the release",
            "OpenA" + "I internal review notes",
            "Generated by ChatGP" + "T",
            "A" + "I-assisted development",
            "OpenA" + "I Code" + "x",
            "A" + "I agent" + "s handoff",
        ]
        self.archive([("BUILD.md", "\n".join(examples))])
        self.assertEqual(self.invoke().returncode, 1)
        findings = json.loads(self.report.read_text())["findings"]
        self.assertEqual([(f["rule"], f["line"]) for f in findings],
                         [("private-process", line) for line in range(1, 9)])
        self.assertFalse(self.manifest.exists())

    def test_unknown_binary_bad_paths_duplicate_and_wrong_version_fail(self):
        symlink = ZipInfo(self.prefix + "link")
        symlink.create_system = 3
        symlink.external_attr = 0o120777 << 16
        self.archive([("app/manrope.woff2", b"\x00\xff"), ("../outside", "text"),
                      ("Name.md", "text"), ("name.md", "text"), (symlink, "target")], version="2.0.0")
        self.assertEqual(self.invoke().returncode, 1)
        report = json.loads(self.report.read_text())
        self.assertEqual({f["rule"] for f in report["findings"]},
                         {"unreviewed-binary-or-encoding", "invalid-archive-member", "version-mismatch"})
        self.assertFalse(self.manifest.exists())

    def test_changed_source_blocks_release_before_installers_run(self):
        self.archive([("README.md", "Reviewed"), ("tests/os.cjs", "// fixture")])
        self.set_reviewed_commit()
        self.archive([("README.md", "Changed after review")])
        result = self.invoke("--build-installers")
        self.assertEqual(result.returncode, 1)
        self.assertFalse(self.manifest.exists())
        self.assertEqual(json.loads(self.report.read_text())["findings"][0]["rule"],
                         "source-commit-mismatch")

    def test_unsigned_build_refuses_existing_installer_outputs(self):
        self.archive([("README.md", "Reviewed"), ("tests/os.cjs", "// fixture")])
        self.set_reviewed_commit()
        outputs = [self.folder / name for name in (
            "RasterChain-Desktop-Setup-1.2.3-x64.exe",
            "rasterchain-desktop_1.2.3_amd64.deb",
            "SHA256SUMS-installers",
        )]
        for output in outputs[:2]:
            output.unlink()
        for output in outputs:
            with self.subTest(output=output.name):
                original = b"previous installer output"
                output.write_bytes(original)
                result = self.invoke("--build-installers")
                self.assertEqual(result.returncode, 2)
                self.assertIn("staging without installers or installer checksums", result.stderr)
                self.assertEqual(output.read_bytes(), original)
                self.assertFalse(self.manifest.exists())
                output.unlink()

    def test_unreadable_member_replaces_prior_pass_and_blocks_manifest(self):
        for failure in ("unsupported-method", "invalid-deflate"):
            with self.subTest(failure=failure):
                with ZipFile(self.source, "w", compression=ZIP_DEFLATED) as zipped:
                    zipped.writestr(self.prefix + "app/package.json", '{"version":"1.2.3"}')
                probe = [sys.executable, self.script, self.folder, "1.2.3", "--audit-only"]
                self.assertEqual(subprocess.run(probe, capture_output=True).returncode, 0)
                self.assertTrue(json.loads(self.report.read_text())["passed"])
                data = bytearray(self.source.read_bytes())
                if failure == "unsupported-method":
                    struct.pack_into("<H", data, 8, 99)
                    struct.pack_into("<H", data, data.index(b"PK\x01\x02") + 10, 99)
                else:
                    name_length, extra_length = struct.unpack_from("<HH", data, 26)
                    data[30 + name_length + extra_length] = 255
                self.source.write_bytes(data)
                self.assertEqual(self.invoke().returncode, 1)
                report = json.loads(self.report.read_text())
                self.assertFalse(report["passed"])
                self.assertEqual(report["sha256"], hashlib.sha256(data).hexdigest())
                self.assertEqual(report["findings"][0]["rule"], "unreadable-or-invalid-archive")
                self.assertFalse(self.manifest.exists())

    def installer_staging(self):
        self.archive([("README.md", "Reviewed"), ("tests/os.cjs", "// fixture")])
        self.set_reviewed_commit()
        for file in self.folder.glob("*.exe"):
            file.unlink()
        for file in self.folder.glob("*.deb"):
            file.unlink()
        return [self.folder, self.folder, "--commit", self.commit]

    def test_direct_installer_requires_audit_and_ignores_supplied_report(self):
        arguments = self.installer_staging()
        self.assertEqual(subprocess.run([sys.executable, self.installer, *arguments[:2]],
                                        capture_output=True).returncode, 2)
        self.assertEqual(self.invoke("--audit-only").returncode, 0)
        self.archive([("README.md", "Substituted source")])
        self.assertEqual(subprocess.run([sys.executable, self.installer, *arguments],
                                        capture_output=True).returncode, 1)
        self.assertEqual(self.invoke().returncode, 1)
        report = json.loads(self.report.read_text())
        self.assertFalse(report["passed"])
        self.assertEqual(report["findings"][0]["rule"], "source-commit-mismatch")
        self.assertFalse(self.manifest.exists())
        self.assertFalse((self.folder / "SHA256SUMS-installers").exists())

    def test_archive_and_report_substitution_during_build_blocks_outputs(self):
        arguments = self.installer_staging()
        result = subprocess.run([sys.executable, self.stub, "swap", *arguments], capture_output=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(b"Source ZIP changed during packaging", result.stderr)
        report = json.loads(self.report.read_text())
        self.assertFalse(report["passed"])
        self.assertEqual(report["findings"][-1]["rule"], "source-changed-after-audit")
        self.assertFalse(list(self.folder.glob("*.exe")))
        self.assertFalse(list(self.folder.glob("*.deb")))
        self.assertFalse((self.folder / "SHA256SUMS-installers").exists())

    def test_audited_installer_can_build_then_finalize_signed_workflow(self):
        arguments = self.installer_staging()
        result = subprocess.run([sys.executable, self.stub, "report-only", *arguments], capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.folder / "SHA256SUMS-installers").is_file())
        self.assertEqual(json.loads(self.report.read_text())["expected_commit"], self.commit)
        installer = self.folder / "RasterChain-Desktop-Setup-1.2.3-x64.exe"
        installer.write_bytes(b"signed fixture")
        self.assertEqual(self.invoke().returncode, 0)
        self.assertEqual(installer.read_bytes(), b"signed fixture")
        self.assertIn(hashlib.sha256(b"signed fixture").hexdigest(), self.manifest.read_text())

    def test_corrupt_zip_is_reported_and_preserves_existing_manifest(self):
        self.source.write_bytes(b"not a ZIP")
        self.manifest.write_text("previous candidate", encoding="utf-8")
        self.assertEqual(self.invoke().returncode, 1)
        self.assertEqual(self.manifest.read_text(), "previous candidate")
        self.assertEqual(json.loads(self.report.read_text())["findings"][0]["rule"],
                         "unreadable-or-invalid-archive")
