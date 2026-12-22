"""Exercise the hosted package gate without Xcode or an Apple SDK."""

import json
import plistlib
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import native_apple


def build_version(target, minimum):
    return f"""Load command 12
       cmd LC_BUILD_VERSION
   cmdsize 32
  platform {target}
       sdk 26.5
     minos {minimum}
    ntools 1
      tool 4
   version 19.0.1
"""


class AppleDeploymentTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.app = root / "Arket.app"
        self.share = self.app / "PlugIns" / "ArketShare.appex"
        self.mac = root / "Arket Mainnet.app" / "Contents"
        self.share.mkdir(parents=True)
        self.mac.mkdir(parents=True)
        config = {"bundle": {"macOS": {"minimumSystemVersion": "14.0"}}}
        (root / "tauri.macos.conf.json").write_text(json.dumps(config))
        self.enterContext(patch.object(native_apple, "NATIVE", root))
        for bundle in (self.app, self.share):
            self.plist(bundle, CFBundleExecutable=bundle.stem, MinimumOSVersion="17.0")
        self.plist(self.mac, CFBundleExecutable="arket-desktop", LSMinimumSystemVersion="14.0.0")
        self.reports = {
            self.app / "Arket": build_version("2", "17.0"),
            self.share / "ArketShare": build_version("IOS", "17.0"),
            self.mac / "MacOS" / "arket-desktop": build_version("1", "14.0"),
            self.mac / "Resources" / "arti": build_version("MACOS", "11.0"),
        }
        self.arch = "arm64"
        self.inspected = []
        self.enterContext(patch("native_apple.platform.machine", return_value="arm64"))
        self.enterContext(patch("native_apple.subprocess.check_output", side_effect=self.inspect))

    def plist(self, folder, **fields):
        (folder / "Info.plist").write_bytes(plistlib.dumps(fields))

    def inspect(self, args, **kwargs):
        if args[0] == "xcodebuild":
            self.assertIn("-alltargets", args)
            self.assertIn("-showBuildSettings", args)
            return json.dumps(
                [
                    {"target": name, "buildSettings": {"IPHONEOS_DEPLOYMENT_TARGET": "17.0"}}
                    for name in ("ArketShare", "Arket")
                ]
            )
        if args[0] == "lipo":
            return self.arch + "\n"
        self.assertEqual(args[:2], ["otool", "-l"])
        self.inspected.append(args[-1])
        return self.reports[args[-1]]

    def test_checks_all_shipped_executables_and_allows_older_companion(self):
        native_apple.verify("ios", self.app)
        native_apple.verify("macos", self.mac)
        self.assertCountEqual(self.inspected, self.reports)

    def test_rejects_wrong_platform_missing_and_ambiguous_load_commands(self):
        for report in (
            "",
            build_version("7", "17.0"),
            build_version("MACOS", "14.0"),
            build_version("2", "17.0") * 2,
        ):
            with self.subTest(report=report), self.assertRaisesRegex(ValueError, "ArketShare"):
                self.reports[self.share / "ArketShare"] = report
                native_apple.verify("ios", self.app)

    def test_disallows_newer_required_os_even_for_sidecar(self):
        self.reports[self.mac / "Resources" / "arti"] = build_version("1", "14.0.1")
        self.reports[self.app / "Arket"] = build_version("2", "17.1")
        with self.assertRaisesRegex(ValueError, "arti needs"):
            native_apple.verify("macos", self.mac)
        with self.assertRaisesRegex(ValueError, "Arket needs"):
            native_apple.verify("ios", self.app)

    def test_rejects_wrong_cpu(self):
        self.arch = "x86_64"
        with self.assertRaisesRegex(ValueError, "expected arm64"):
            native_apple.verify("ios", self.app)

    def test_rejects_bundle_minimum_different_from_project(self):
        self.plist(self.share, CFBundleExecutable="ArketShare", MinimumOSVersion="18.0")
        self.plist(self.mac, CFBundleExecutable="arket-desktop", LSMinimumSystemVersion="15.0")
        for platform, folder in (("ios", self.app), ("macos", self.mac)):
            with self.subTest(platform=platform), self.assertRaisesRegex(ValueError, "Info.plist"):
                native_apple.verify(platform, folder)
