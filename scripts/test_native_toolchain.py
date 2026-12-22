import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from native_toolchain import native_versions, wallet_versions


class NativeToolchainTest(unittest.TestCase):
    def setUp(self):
        self.rust = {"rustc": "1.97.0", "cargo": "1.97.0"}
        self.reports = {("cargo", "-V"): "cargo 1.97.0 (abc123 2026-01-01)\n"}
        self.host("x86_64-unknown-linux-gnu")
        command = patch("native_toolchain._run", side_effect=lambda *args: self.reports[args])
        command.start()
        self.addCleanup(command.stop)

    def host(self, target):
        self.reports["rustc", "-vV"] = f"rustc 1.97.0 (abc123 2026-01-01)\nhost: {target}\n"

    def test_wallet_reports_only_version_numbers_from_the_asset_worker(self):
        self.reports.update({
            ("node", "--version"): "v24.22.1\n",
            ("npm", "--version"): "11.8.0\n",
            ("go", "-C", "server", "env", "GOVERSION"): "go1.26.12\n",
            ("rsvg-convert", "--version"): "rsvg-convert version 2.61.3\nlibraries used:\n  cairo 1.18.4\n",
        })
        with patch.object(Path, "read_text", return_value="tinygo version 0.44.0 linux/amd64 (/private/path)"):
            self.assertEqual(wallet_versions(), {
                "node": "24.22.1", "npm": "11.8.0", "go": "1.26.12", "librsvg": "2.61.3", "tinygo": "0.44.0",
            })

    def test_native_desktop_and_mingw(self):
        self.reports["cc", "-dumpfullversion", "-dumpversion"] = "14.2.0\n"
        self.assertEqual(native_versions("linux", False), ("x86_64-unknown-linux-gnu", self.rust | {"cc": "14.2.0"}))
        for version in ("13.3.0", "13-posix", "14-win32"):
            self.reports["x86_64-w64-mingw32-gcc", "-dumpfullversion", "-dumpversion"] = version + "\n"
            self.assertEqual(native_versions("windows", True), ("x86_64-pc-windows-gnu", self.rust | {"mingw": version}))
        self.host("x86_64-pc-windows-msvc")
        self.assertEqual(native_versions("windows", False), ("x86_64-pc-windows-msvc", self.rust))

    def test_xcode_selects_the_device_sdk_and_swift_only_for_ios(self):
        self.host("x86_64-apple-darwin")
        self.reports["xcodebuild", "-version"] = "Xcode 26.3\nBuild version 17C529\n"
        self.reports["xcrun", "clang", "--version"] = "Apple clang version 17.0.0 (clang-1700)\n"
        self.reports["xcrun", "--sdk", "macosx", "--show-sdk-version"] = "26.1\n"
        common = self.rust | {"xcode": "26.3", "clang": "17.0.0"}
        self.assertEqual(native_versions("macos", False), ("x86_64-apple-darwin", common | {"sdk": "26.1"}))
        self.reports["xcrun", "--sdk", "iphoneos", "--show-sdk-version"] = "26.2\n"
        self.reports["xcrun", "swiftc", "--version"] = "Apple Swift version 6.2.3 (swiftlang-6.2.3)\n"
        ios = common | {"sdk": "26.2", "swift": "6.2.3"}
        self.assertEqual(native_versions("ios", False), ("aarch64-apple-ios", ios))

    def test_cross_apple_uses_the_selected_sdk_and_linker(self):
        self.reports["clang", "--version"] = "Ubuntu clang version 18.1.8\nInstalledDir: /private/path\n"
        self.reports["ld64.lld", "--version"] = "Ubuntu LLD 18.1.8\n"
        tools = self.rust | {"clang": "18.1.8", "lld": "18.1.8", "sdk": "26.4"}
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, ARKET_APPLE_SDK_DIR=root):
            for platform, sdk, target in [
                ("macos", "MacOSX", "aarch64-apple-darwin"),
                ("ios", "iPhoneOS", "aarch64-apple-ios"),
            ]:
                settings = Path(root) / f"{sdk}.sdk" / "SDKSettings.json"
                settings.parent.mkdir()
                settings.write_text('{"Version": "26.4"}', encoding="utf-8")
                self.assertEqual(native_versions(platform, True), (target, tools))
                settings.unlink()

    def test_android_uses_selected_ndk_and_jdk(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, NDK_HOME=root, JAVA_HOME=root):
            (Path(root) / "source.properties").write_text("Pkg.Revision = 29.0.14206865\n", encoding="utf-8")
            clang = Path(root) / "toolchains/llvm/prebuilt/linux-x86_64/bin/clang"
            self.reports[clang, "--version"] = "Android (12345, based on r530567) clang version 19.0.1 (abc)\n"
            self.reports[Path(root) / "bin/javac", "-version"] = "javac 21.0.13\n"
            tools = self.rust | {"ndk": "29.0.14206865", "clang": "19.0.1", "jdk": "21.0.13"}
            self.assertEqual(native_versions("android", False), ("aarch64-linux-android", tools))

    def test_unrecognised_output_is_never_published_or_quoted(self):
        self.host("/private/path")
        with self.assertRaisesRegex(ValueError, "^Could not identify the native Rust target$"):
            native_versions("linux", False)
        self.reports["cargo", "-V"] = "cargo /private/path/1.97.0\n"
        with self.assertRaisesRegex(ValueError, "^Missing or invalid cargo version$"):
            native_versions("ios", False)
