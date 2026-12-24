"""Exercise the shared packaging commands without native toolchains."""

import hashlib
import importlib.util
import json
import os
import plistlib
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from contextlib import chdir, contextmanager
from pathlib import Path
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("native_package", Path(__file__).with_name("native-package.py"))
package = importlib.util.module_from_spec(spec)
spec.loader.exec_module(package)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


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

    def test_desktop_trade_handler_is_separate_from_payment_links(self):
        native = Path(__file__).resolve().parents[1] / "native"
        types = plistlib.loads((native / "Info.plist").read_bytes())["CFBundleURLTypes"]
        payments = ["bitcoin", "lightning", "ark"]
        self.assertEqual([item["CFBundleURLSchemes"] for item in types], [payments, ["arket-trade"]])
        hooks = (native / "payment-links.nsh").read_text()
        self.assertIn(r'\URLAssociations" "arket-trade" "${BUNDLEID}.Trade"', hooks)
        for protocol in payments:
            self.assertIn(rf'\URLAssociations" "{protocol}" "${{BUNDLEID}}.Payment"', hooks)

        script = self.root / "install-links.sh"
        shutil.copyfile(native / script.name, script)
        for name in ("arket-desktop", "arti", "arket-icon.png"):
            (self.root / name).touch(mode=0o755)
        env = dict(self.env, XDG_DATA_HOME=str(self.root))
        subprocess.run(["bash", script, "install"], env=env, check=True)
        entry, = (self.root / "applications").glob("*.desktop")
        mime = next(line for line in entry.read_text().splitlines() if line.startswith("MimeType="))
        self.assertEqual(mime, "MimeType=" + "".join(
            f"x-scheme-handler/{scheme};" for scheme in [*payments, "arket-trade"]
        ))
        subprocess.run(["bash", script, "remove"], env=env, check=True)
        self.assertFalse(entry.exists())

    @contextmanager
    def builder(self, platform, network="mainnet", portable=False):
        cross = portable and platform != "android"
        target, extra = {
            ("linux", False): ("x86_64-unknown-linux-gnu", "cc"),
            ("windows", False): ("x86_64-pc-windows-msvc", ""),
            ("windows", True): ("x86_64-pc-windows-gnu", "mingw"),
            ("macos", False): ("aarch64-apple-darwin", "clang sdk xcode"),
            ("macos", True): ("aarch64-apple-darwin", "clang sdk lld"),
            ("ios", False): ("aarch64-apple-ios", "clang sdk swift xcode"),
            ("ios", True): ("aarch64-apple-ios", "clang sdk lld"),
            ("android", False): ("aarch64-linux-android", "ndk clang jdk"),
        }[platform, cross]
        native = dict.fromkeys(["rustc", "cargo", *extra.split()], "18.1")
        if platform == "windows" and cross:
            native["mingw"] = "13-posix"
        wallet = dict.fromkeys(["node", "npm", "go", "tinygo", "librsvg"], "1.2.3")
        env = dict(self.env, TARGET_NETWORK=network, TARGET_PLATFORM=platform)
        with (
            tempfile.TemporaryDirectory(dir=self.root) as checkout,
            chdir(checkout),
            patch.dict(os.environ, env, clear=True),
            patch.object(package, "native_versions", return_value=(target, native.copy())) as versions,
        ):
            metadata = {"commit": env["GITHUB_SHA"], "network": network, "tools": wallet}
            Path(".local").mkdir()
            Path(".local/native-build.json").write_text(json.dumps(metadata))
            assets = self.root / "assets/assets.tgz"
            assets.parent.mkdir(exist_ok=True)
            assets.write_bytes(b"wallet")
            inputs = {"assets.tgz": sha256(b"wallet")}
            files = ["package-lock.json", "server/go.sum", "server/go.mod"]
            files.append("native/ios/tor-native/Cargo.lock" if platform == "ios" else "native/Cargo.lock")
            if platform in ("android", "macos", "windows"):
                files.append("native/cli/package-lock.json")
            for file in files:
                path = Path(file)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(file.encode())
                inputs[file] = sha256(file.encode())
            tools = wallet | native
            if platform == "ios" and cross:
                (self.root / "apple").mkdir(exist_ok=True)
                swift = b"# swift 6.1.2 sdk 18.1\n"
                (self.root / "apple/swift.sha256").write_bytes(swift)
                inputs["swift.sha256"] = sha256(swift)
                tools["swift"] = "6.1.2"
            yield {
                **metadata, "schema": 1, "platform": platform, "target": target,
                "tools": tools, "inputs": inputs,
            }, versions

    def record_unsigned(self):
        apk = self.root / "unsigned/arket-arm64-unsigned.apk"
        apk.parent.mkdir(exist_ok=True)
        apk.write_bytes(b"unsigned")
        package.record_android()
        # The APK signing worker receives only the transfer, not the build tree.
        Path(".local/native-build.json").unlink()
        return apk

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
                with self.subTest(source=source, network=network), self.builder(
                    platform, network, portable
                ) as (expected, versions):
                    src = Path(source)
                    src.parent.mkdir(parents=True, exist_ok=True)
                    payload = source.encode()
                    src.write_bytes(payload)
                    if platform == "android":
                        self.record_unsigned()
                        expected["inputs"]["unsigned.apk"] = sha256(b"unsigned")
                    package.collect(platform, test_package=portable)
                    versions.assert_called_once_with(platform, portable and platform != "android")
                    name = ("arket-" if portable else "") + network + "-" + src.name.replace(" ", "-")
                    out = Path("packages")
                    build = (out / "BUILD.json").read_bytes()
                    self.assertEqual(json.loads(build), {**expected, "package": name, "sha256": sha256(payload)})
                    sums = f"{sha256(payload)}  {name}\n{sha256(build)}  BUILD.json\n"
                    self.assertEqual(
                        {p.name: p.read_bytes() for p in out.iterdir()},
                        {
                            name: payload,
                            "BUILD.json": build,
                            "COMMIT": (self.env["GITHUB_SHA"] + "\n").encode(),
                            "SHA256SUMS": sums.encode(),
                        },
                    )

    def test_mingw_thread_model_is_specific_to_the_cross_compiler(self):
        _, versions = self.enterContext(self.builder("windows", portable=True))
        package_file = Path("windows-x64-test.zip")
        package_file.write_bytes(b"windows")
        tools = versions.return_value[1]
        for tool, value in (("mingw", "13-posix /private/path"), ("mingw", "13-custom"), ("cargo", "13-posix")):
            with self.subTest(tool=tool, value=value), patch.dict(tools, {tool: value}), self.assertRaisesRegex(
                ValueError, "Invalid build tool version"
            ):
                package.collect("windows", test_package=True)
        self.assertFalse(Path("packages").exists())

    def test_no_candidate_for_missing_ambiguous_or_empty_inputs(self):
        self.enterContext(self.builder("ios"))
        ipa = Path("native/ios/build/Arket.ipa")
        ipa.parent.mkdir(parents=True)
        with self.assertRaisesRegex(ValueError, "Expected one"):
            package.collect("ios", test_package=False)
        ipa.touch()
        with self.assertRaisesRegex(ValueError, "Arket.ipa"):
            package.collect("ios", test_package=False)
        ipa.write_bytes(b"one")
        ipa.with_name("extra.ipa").write_bytes(b"two")
        with self.assertRaisesRegex(ValueError, "Expected one"):
            package.collect("ios", test_package=False)
        self.assertFalse(Path("packages").exists())

    def test_rejects_stale_wallet_assets(self):
        self.enterContext(self.builder("linux"))
        Path("arket-linux.tar.gz").write_bytes(b"linux")
        for key, value in (("GITHUB_SHA", "b" * 40), ("TARGET_NETWORK", "mutinynet")):
            with self.subTest(key=key), patch.dict(os.environ, {key: value}), self.assertRaisesRegex(
                ValueError, "revision or network"
            ):
                package.collect("linux", test_package=False)
        self.assertFalse(Path("packages").exists())

    def test_rejects_changed_unsigned_apk(self):
        self.enterContext(self.builder("android", portable=True))
        self.record_unsigned().write_bytes(b"changed")
        Path("arm64.apk").write_bytes(b"signed")
        with self.assertRaisesRegex(ValueError, "BUILD.json"):
            package.collect("android", test_package=True)
        self.assertFalse(Path("packages").exists())

    def test_rejects_swift_objects_built_with_another_sdk(self):
        self.enterContext(self.builder("ios", portable=True))
        (self.root / "apple/swift.sha256").write_text("# swift 6.1.2 sdk 17.0\n")
        Path("unsigned.ipa").write_bytes(b"ios")
        with self.assertRaisesRegex(ValueError, "SDK"):
            package.collect("ios", test_package=True)
        self.assertFalse(Path("packages").exists())
