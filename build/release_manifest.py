"""Audit a Desktop source ZIP and produce the release checksum manifest."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import zlib
from zipfile import BadZipFile, ZipFile

MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
MAX_TEXT_BYTES = 4 * 1024 * 1024
MAX_EXPANDED_BYTES = 64 * 1024 * 1024
POLICY = 1
FONT = "app/manrope.woff2"
FONT_SHA256 = "47848b4e2310a265e9a5944aa099545c320c65658c63bd0f351036306a07eb1f"
RULES = {
    "local-tool-state": r"(?i)(?<![\w.])\.(?:code[x]|claud[e]|curso[r])(?:/|\b)",
    "local-instructions": r"(?i)(?<![\w.])(?:agent[s]|claud[e]|gemin[i])\.md\b",
    "private-process": r"(?i)\b(?:code[x]\s+(?:cloud|chat|thread|session|handoff|run)|chatgp[t]\s+(?:chat|thread|handoff|workspace|rollout)|opena[i]\s+(?:code[x]|internal|workspace|agent|chat|handoff)|generated\s+by\s+chatgp[t]|a[i][ -]assisted\s+development|dedicated\s+(?:linux\s+)?clou[d]\s+workspace|(?:sub-?agents?|A[I] agent[s]?)\s+(?:handoff|orchestration|delegation|transcript))\b",
    "private-workspace": r"(?i)(?:\b[a-z]:/(?:desktop|rasterchain|projects|projectbackups)(?:/|\b)|/workspac[e]/|/dev/sh[m]/|(?<![\w.])\.(?:out|work)/(?:[\w.]))",
    "personal-profile": r"(?i)(?:\b[a-z]:/user[s]/(?!example user(?:/|$))[\w.-]+(?:/|$)|/(?:home|User[s])/(?!example(?:/|$)|user(?:/|$))[\w.-]+/)",
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def audit(archive, version):
    report = dict(policy=POLICY, archive=archive.name, sha256=None, bytes=None,
                  text_members=[], reviewed_binary_members=[], findings=[])
    expected_root = f"Desktop-v{version}/"
    seen = set()

    def finding(rule, member=None, line=None):
        report["findings"].append(dict(rule=rule, member=member, line=line))

    def scan(text, name, line=None):
        # Source literals may escape Windows path separators.
        normalized = re.sub(r"\\+", "/", text)
        for rule, pattern in RULES.items():
            if re.search(pattern, normalized):
                finding(rule, name, line)

    try:
        with archive.open("rb") as stream:
            data = stream.read(MAX_ARCHIVE_BYTES + 1)
        if len(data) > MAX_ARCHIVE_BYTES:
            finding("archive-size-limit")
            return {**report, "passed": False}
        if not data:
            raise ValueError("empty archive")
        report.update(sha256=digest(data), bytes=len(data))
        with ZipFile(io.BytesIO(data)) as zipped:
            entries = zipped.infolist()
            if len(entries) > 2000 or sum(entry.file_size for entry in entries) > MAX_EXPANDED_BYTES:
                raise ValueError("archive member limits")
            for entry in entries:
                name = entry.orig_filename
                relative = name.removeprefix(expected_root)
                parts = relative.rstrip("/").split("/")
                mode = stat.S_IFMT(entry.external_attr >> 16)
                if (not name.startswith(expected_root) or "\\" in name or "\x00" in name
                        or any(part in ("", ".", "..") or ":" in part for part in parts if relative)
                        or name.casefold() in seen or mode not in (0, stat.S_IFREG, stat.S_IFDIR)
                        or (mode == stat.S_IFDIR and not entry.is_dir())):
                    finding("invalid-archive-member", name)
                    continue
                seen.add(name.casefold())
                scan(relative, name)
                if entry.is_dir():
                    continue
                if entry.file_size > MAX_TEXT_BYTES:
                    finding("size-limit", name)
                    continue
                raw = zipped.read(entry)
                if relative == FONT and digest(raw) == FONT_SHA256:
                    report["reviewed_binary_members"].append(name)
                    continue
                encoding = "utf-16" if raw.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
                try:
                    text = raw.decode(encoding)
                    if "\0" in text:
                        raise UnicodeError()
                except UnicodeError:
                    finding("unreviewed-binary-or-encoding", name)
                    continue
                report["text_members"].append(name)
                for line, content in enumerate(text.splitlines(), 1):
                    scan(content, name, line)
            if expected_root + "app/package.json" not in zipped.namelist():
                finding("missing-package-metadata")
            else:
                metadata = json.loads(zipped.read(expected_root + "app/package.json"))
                if not isinstance(metadata, dict) or metadata.get("version") != version:
                    finding("version-mismatch")
    except (OSError, ValueError, KeyError, RuntimeError, EOFError, BadZipFile, zlib.error):
        finding("unreadable-or-invalid-archive")
    report["passed"] = not report["findings"]
    return report


def write_report(folder, report):
    destination = folder / "source-archive-audit.json"
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=folder, delete=False) as stream:
        temporary = Path(stream.name)
        stream.write(json.dumps(report, indent=2) + "\n")
    try:
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)
    return destination


def audit_release(folder, version, commit):
    archive = folder / f"Desktop-source-v{version}.zip"
    report = audit(archive, version)
    if commit:
        report["expected_commit"] = commit
        if report["passed"]:
            try:
                repository = Path(__file__).resolve().parents[1]
                object_type = subprocess.run(
                    ["git", "cat-file", "-t", commit], cwd=repository, check=True, capture_output=True,
                ).stdout.strip()
                if object_type != b"commit":
                    raise ValueError("expected a commit")
                versioned_archive = subprocess.run(
                    ["git", "archive", "--format=zip", f"--prefix=Desktop-v{version}/", commit],
                    cwd=repository, check=True, capture_output=True,
                ).stdout
                matches_commit = digest(versioned_archive) == report["sha256"]
            except (OSError, ValueError, subprocess.CalledProcessError):
                matches_commit = False
            report["commit_archive_matches"] = matches_commit
            if not matches_commit:
                report["findings"].append(dict(rule="source-commit-mismatch", member=None, line=None))
                report["passed"] = False
    report_file = write_report(folder, report)
    print(f"{'PASS' if report['passed'] else 'FAIL'} {report_file}")
    return report


def archive_still_matches(folder, report):
    try:
        with (folder / report["archive"]).open("rb") as stream:
            current = hashlib.file_digest(stream, "sha256").hexdigest()
    except OSError:
        current = None
    if current == report["sha256"]:
        write_report(folder, report)
        return True
    report.update(passed=False, observed_sha256=current, commit_archive_matches=False)
    report["findings"].append(dict(rule="source-changed-after-audit", member=None, line=None))
    write_report(folder, report)
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("version")
    parser.add_argument("--audit-only", action="store_true")
    parser.add_argument("--commit", help="Full reviewed Git commit ID")
    parser.add_argument("--build-installers", action="store_true",
                        help="Build unsigned installers in the staging directory after the audit")
    args = parser.parse_args()
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", args.version):
        parser.error("provide a stable version number without a v prefix")
    if not args.audit_only and not args.commit:
        parser.error("--commit is required for a release manifest")
    if args.commit and not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", args.commit):
        parser.error("--commit must be a full Git commit ID")
    if args.audit_only and args.build_installers:
        parser.error("--build-installers requires manifest generation")
    folder = args.directory.resolve()
    version = args.version
    report = audit_release(folder, version, args.commit)
    if not report["passed"]:
        return 1
    archive = folder / report["archive"]
    if args.audit_only:
        return 0
    manifest = folder / "SHA256SUMS"
    if manifest.exists() or manifest.is_symlink():
        parser.error("use a fresh staging directory")
    assets = [
        f"RasterChain-Desktop-Setup-{version}-x64.exe",
        f"rasterchain-desktop_{version}_amd64.deb",
        "RasterChain-Desktop-linux-amd64.zip",
        "RasterChain-Desktop-windows-amd64.zip",
    ]
    if args.build_installers:
        installer_outputs = [folder / name for name in (*assets[:2], "SHA256SUMS-installers")]
        if any(path.exists() or path.is_symlink() for path in installer_outputs):
            parser.error("--build-installers requires staging without installers or installer checksums")
        installer = Path(__file__).with_name("installers.py")
        subprocess.run([sys.executable, installer, folder, folder, "--commit", args.commit], check=True)
    checksums = [f"{report['sha256']}  {archive.name}"]
    for name in assets:
        with (folder / name).open("rb") as stream:
            checksums.append(f"{hashlib.file_digest(stream, 'sha256').hexdigest()}  {name}")
    if not archive_still_matches(folder, report):
        print("Source ZIP changed after the audit.", file=sys.stderr)
        return 1
    # Refuse to overwrite a prior handoff. Generate in a fresh staging folder.
    with manifest.open("x", encoding="utf-8", newline="\n") as stream:
        stream.write("\n".join(checksums) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
