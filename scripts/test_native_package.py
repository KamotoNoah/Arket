"""Exercise the shared packaging commands without native toolchains."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path


class NativePackageTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = {
            "PATH": os.environ["PATH"],
            "RUNNER_TEMP": tmp.name,
            "GITHUB_SHA": "a" * 40,
            "TARGET_NETWORK": "mainnet",
            "TARGET_PLATFORM": "linux",
        }

    def test_prepare_requires_the_selected_network(self):
        for file in (
            "scripts/native-ci.sh",
            "scripts/native-web.sh",
            "scripts/native-edition.mjs",
            "native/install-links.sh",
            "native/tauri.conf.json",
        ):
            target = self.root / file
            target.parent.mkdir(exist_ok=True)
            shutil.copyfile(file, target)
        (self.root / "assets").mkdir()
        descriptor = self.root / "service.json"
        descriptor.write_text('{"network":"mainnet"}')
        with tarfile.open(self.root / "assets/assets.tgz", "w:gz") as bundle:
            bundle.add(descriptor, ".local/native-web/service.json")
        cmd = ["bash", "scripts/native-ci.sh", "prepare"]
        mismatch = subprocess.run(
            cmd,
            cwd=self.root,
            env=dict(self.env, TARGET_NETWORK="mutinynet"),
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(mismatch.returncode, 0)
        self.assertIn("networks differ", mismatch.stderr)
        subprocess.run(cmd, cwd=self.root, env=self.env, check=True)
        config = json.loads((self.root / "native/tauri.conf.json").read_text())
        self.assertEqual(config["identifier"], "org.arket.mainnet")
        self.assertIn("id=org.arket.mainnet", (self.root / "native/install-links.sh").read_text())

    def collect(self, platform, *args):
        return subprocess.run(
            [sys.executable, Path("scripts/native-package.py").resolve(), *args],
            env=dict(self.env, TARGET_PLATFORM=platform),
            cwd=self.root,
            check=False,
            capture_output=True,
            text=True,
        )

    def test_output_names_revision_and_digests(self):
        for platform, source, portable in (
            ("linux", "arket-linux.tar.gz", False),
            ("windows", "native/target/release/bundle/nsis/Arket Mainnet.exe", False),
            ("macos", "native/target/release/bundle/dmg/Arket Mainnet.dmg", False),
            ("ios", "native/ios/build/Arket.ipa", False),
            ("windows", "windows-x64-test.zip", True),
            ("macos", "macos-arm64-test.zip", True),
            ("ios", "unsigned.ipa", True),
            ("android", "arm64.apk", True),
        ):
            for network in ("mainnet", "mutinynet"):
                with self.subTest(source=source, network=network):
                    self.env["TARGET_NETWORK"] = network
                    src = self.root / source
                    src.parent.mkdir(parents=True, exist_ok=True)
                    payload = source.encode()
                    src.write_bytes(payload)
                    result = self.collect(platform, *(["--test-package"] if portable else []))
                    self.assertEqual(result.returncode, 0, result.stderr)
                    name = ("arket-" if portable else "") + network + "-" + src.name
                    out = self.root / "packages"
                    self.assertEqual(
                        {p.name: p.read_bytes() for p in out.iterdir()},
                        {
                            name: payload,
                            "COMMIT": (self.env["GITHUB_SHA"] + "\n").encode(),
                            "SHA256SUMS": f"{hashlib.sha256(payload).hexdigest()}  {name}\n".encode(),
                        },
                    )
                    shutil.rmtree(out)

    def test_no_candidate_for_missing_ambiguous_or_empty_inputs(self):
        ipa = self.root / "native/ios/build/Arket.ipa"
        ipa.parent.mkdir(parents=True)
        self.assertNotEqual(self.collect("ios").returncode, 0)
        ipa.touch()
        self.assertNotEqual(self.collect("ios").returncode, 0)
        ipa.write_bytes(b"one")
        ipa.with_name("extra.ipa").write_bytes(b"two")
        self.assertNotEqual(self.collect("ios").returncode, 0)
        self.assertFalse((self.root / "packages").exists())
