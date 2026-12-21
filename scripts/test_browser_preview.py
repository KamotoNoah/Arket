"""Run the browser launcher in a tiny checkout, without Docker or Playwright."""
import hashlib
import os
from pathlib import Path
import platform
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SIGNATURES = ".github/actions/signed-artifact/signatures.py"
ASSETS = ["index.html", "admin.html", "trade-lab.html", "exit-verify.wasm", "wasm_exec.js"]
BUILT = 946684800  # Older than every checkout input.


class BrowserPreview(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.env = {
            "PATH": f"{self.repo}/bin:{os.environ['PATH']}", "HOME": temp.name,
            "ARKET_TEST_DATABASE_URL": "fixture", "ARKET_SERVICE_RELAYS": "fixture",
            "ARKET_BOARDING_FIXTURE": "fixture",
        }
        for script in ["test-browser.sh", "test-services.sh", "browser-preview.sh", "artifact-root.mjs"]:
            self.write(f"scripts/{script}", (ROOT / "scripts" / script).read_text())
        self.write("package.json", '{"version":"1.0.0"}')
        self.write("web/src/app.ts", "checkout")
        self.write("web/public/logo.svg", "checkout")
        self.write("scripts/build-admin-case.mjs", """
import { appendFileSync, writeFileSync } from 'node:fs';
appendFileSync('calls', 'helper\\n');
writeFileSync('web/admin-case.cjs', 'refreshed');
""")
        self.write("bin/npm", """#!/bin/bash
set -eu
echo "$*" >> calls
test "$*" = 'run build'
test -z "${ARKET_WEB_RELEASE+x}${ARKET_WEB_PROXY_PREVIEW+x}"
echo rebuilt > web/dist/index.html
echo rebuilt > web/dist/trade-lab.html
echo rebuilt > web/admin-case.cjs
""").chmod(0o755)
        self.write("node_modules/.bin/playwright", """#!/bin/bash
set -eu
echo "$*" >> calls
if [[ -n ${ARKET_TEST_WEB_ROOT:-} ]]; then
  realpath "$ARKET_TEST_WEB_ROOT" > served
  cat "$(dirname "$ARKET_TEST_WEB_ROOT")/admin-case.cjs" > helper
fi
""").chmod(0o755)
        self.calls = self.write("calls", "")

    def write(self, path, text):
        target = self.repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)
        return target

    def command(self, *args, success=True):
        result = subprocess.run(args, cwd=self.repo, env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        return result.stdout.strip() if success else result.stderr

    def browser(self, error=None):
        output = self.command("bash", "scripts/test-browser.sh", "--shard=1/6", success=error is None)
        if error is not None:
            self.assertIn(error, output)
            self.assertEqual(self.calls.read_text(), "", "Unexpected build, helper or Playwright call")
            self.assertFalse((self.repo / "web/dist").exists())
            self.assertFalse((self.repo / "web/admin-case.cjs").exists())
        return output

    def signed_download(self, *, missing=None, empty=None, commit=None, bad_checksum=False):
        self.write(SIGNATURES, (ROOT / SIGNATURES).read_text())
        self.command("git", "init", "-q")
        self.command("git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                     "commit", "--allow-empty", "-qm", "fixture")
        self.env["GITHUB_SHA"] = self.command("git", "rev-parse", "HEAD")
        self.env["ARKET_CI_PREVIEW"] = str(self.repo / "download")
        self.write("download/COMMIT", (commit or self.env["GITHUB_SHA"]) + "\n")
        name = "arket-1.0.0-" + "-".join(self.command("go", "env", "GOOS", "GOARCH").splitlines())
        for path in ["web/" + asset for asset in ASSETS] + ["admin-case.cjs"]:
            if path != missing:
                file = self.write(f"{name}/{path}", "" if path == empty else f"signed {path}")
                os.utime(file, (BUILT, BUILT))
        archive = self.repo / "download" / (name + ".tar.gz")
        self.command("tar", "-czf", archive, name)
        digest = "0" * 64 if bad_checksum else hashlib.sha256(archive.read_bytes()).hexdigest()
        self.write(f"download/{archive.name}.sha256", f"{digest}  {archive.name}\n")
        self.command("python3", SIGNATURES, "ci", "download")
        return archive

    def test_shard_uses_signed_files_despite_newer_sources_and_lends_helper_to_isolated_bundle(self):
        archive = self.signed_download()
        isolated = self.write("isolated/dist/index.html", "isolated").parent
        self.env["ARKET_TEST_WEB_ROOT"] = str(isolated)
        self.browser()
        self.assertEqual(self.calls.read_text(), "test --config web/playwright.config.ts --shard=1/6\n")
        for path, source in [(f"dist/{asset}", f"web/{asset}") for asset in ASSETS] + [
            ("admin-case.cjs", "admin-case.cjs"), ("public/exit-verify.wasm", "web/exit-verify.wasm"),
            ("public/wasm_exec.js", "web/wasm_exec.js"),
        ]:
            restored = self.repo / "web" / path
            self.assertEqual(restored.read_text(), f"signed {source}")
            self.assertEqual(restored.stat().st_mtime, BUILT)
        self.assertEqual((self.repo / ".local" / archive.name).read_bytes(), archive.read_bytes())
        self.assertEqual((self.repo / "served").read_text().strip(), str(isolated))
        self.assertEqual((self.repo / "helper").read_text(), "signed admin-case.cjs")
        self.assertFalse((isolated.parent / "admin-case.cjs").exists())

    def test_missing_lab_stops_the_shard(self):
        self.signed_download(missing="web/trade-lab.html")
        self.browser(error="trade-lab.html")

    def test_empty_download_path_does_not_select_a_local_build(self):
        self.env["ARKET_CI_PREVIEW"] = ""
        self.browser(error="Expected the signed preview directory")

    def test_empty_helper_stops_the_shard(self):
        self.signed_download(empty="admin-case.cjs")
        self.browser(error="admin-case.cjs")

    def test_invalid_signature_stops_the_shard(self):
        self.signed_download()
        (self.repo / "download/COMMIT.asc").unlink()
        self.browser(error="detached signatures")

    def test_gpg_failure_reaches_runner_without_traceback(self):
        self.signed_download()
        self.write("bin/gpg", """#!/bin/bash
echo 'gpg: no writable keyring found: Not found' >&2
exit 2
""").chmod(0o755)
        error = self.browser(error="keyring")
        self.assertIn(platform.system(), error)
        self.assertIn("GPG", error)
        self.assertNotIn("Traceback", error)

    def test_wrong_signed_commit_stops_the_shard(self):
        self.signed_download(commit="b" * 40)
        self.browser(error="does not match")

    def test_wrong_checkout_stops_the_shard(self):
        self.signed_download()
        self.command("git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                     "commit", "--allow-empty", "-qm", "different checkout")
        self.browser(error="does not match")

    def test_wrong_signed_checksum_stops_the_shard(self):
        self.signed_download(bad_checksum=True)
        self.browser(error="checksum mismatch")

    def test_local_preview_refreshes_helper_but_rebuilds_stale_or_incomplete_assets(self):
        self.env.update(ARKET_WEB_RELEASE="pin", ARKET_WEB_PROXY_PREVIEW="pin")
        for path in ["package-lock.json", "web/index.html", "web/vite.config.ts", "web/compress.ts",
                     "web/help-markdown.ts", "web/module-workers.ts", "native/notice-content.json",
                     "server/internal/market/catalog.json", "server/internal/httpapi/admin-actions.json",
                     "server/cmd/exitverify/main.go", "server/internal/bitcoin/exit.go",
                     "server/internal/deployment/network.go", "server/go.mod", "server/go.sum",
                     "scripts/build-exit.sh", "web/public/exit-verify.wasm", "web/public/wasm_exec.js"]:
            self.write(path, "checkout")
        for asset in ASSETS:
            self.write(f"web/dist/{asset}", "local")
        self.browser()
        self.assertEqual((self.repo / "web/admin-case.cjs").read_text(), "refreshed")
        source = self.repo / "web/src/app.ts"
        newer = (self.repo / "web/dist/index.html").stat().st_mtime + 1
        os.utime(source, (newer, newer))
        self.browser()
        os.utime(source, (BUILT, BUILT))
        (self.repo / "web/dist/trade-lab.html").unlink()
        self.browser()
        self.assertEqual([line.split()[0] for line in self.calls.read_text().splitlines()],
                         ["helper", "test", "run", "test", "run", "test"])
