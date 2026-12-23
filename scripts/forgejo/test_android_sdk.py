"""Exercise the Android SDK action without downloading tools or booting a device."""

import io
import runpy
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[2] / ".github/actions/android-sdk/sdk.py"
sdk = SimpleNamespace(**runpy.run_path(str(SCRIPT)))


class AndroidSdkTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.manager = self.root / "cmdline-tools/latest/bin/sdkmanager"
        self.image = self.root / sdk.IMAGE.replace(";", "/")
        self.ndk = self.root / "ndk" / sdk.NDK
        self.run_manager = self.enterContext(patch("subprocess.run"))

    def provision(self, *files):
        for name in files:
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch(mode=0o755)

    def test_cache_paths_and_warm_install(self):
        llvm = self.ndk / "toolchains/llvm/prebuilt/linux-x86_64/bin"
        self.provision(
            self.ndk / "source.properties", llvm / "llvm-readelf",
            llvm / "aarch64-linux-android24-clang", llvm / "x86_64-linux-android24-clang",
            "platforms/android-36/android.jar", "platforms/android-37.0/android.jar",
            "build-tools/36.0.0/aapt2", "build-tools/36.0.0/apksigner", "build-tools/36.0.0/zipalign",
            "emulator/emulator", self.image / "system.img", self.image / "package.xml",
        )
        for component, paths in (("build", [self.ndk]), ("device", [self.root / "emulator", self.image])):
            with self.subTest(component=component):
                output = io.StringIO()
                sdk.plan(self.root, component, output)
                lines = output.getvalue().splitlines()
                self.assertIn("missing=false", lines)
                self.assertEqual(lines[lines.index("paths<<SDK") + 1:], [*map(str, paths), "SDK"])
                sdk.install(self.root, component)
        self.run_manager.assert_not_called()

    def test_only_missing_image_is_requested_and_rechecked(self):
        self.provision("emulator/emulator", self.image / "package.xml")

        def download(command, **kwargs):
            self.provision(self.image / "system.img")
            return subprocess.CompletedProcess(command, 0, "")

        self.run_manager.side_effect = download
        sdk.install(self.root, "device")
        self.run_manager.assert_called_once_with([self.manager, sdk.IMAGE], check=True)

    def test_successful_exit_with_incomplete_sdk_is_a_failure(self):
        self.run_manager.return_value = subprocess.CompletedProcess([self.manager], 0, "")
        with self.assertRaisesRegex(SystemExit, "missing or incomplete"):
            sdk.install(self.root, "build")

    def test_install_failures_stop_both_build_and_device_setup(self):
        self.run_manager.side_effect = subprocess.CalledProcessError(1, [self.manager])
        for component in ("build", "device"):
            with self.subTest(component=component), self.assertRaises(subprocess.CalledProcessError):
                sdk.install(self.root, component)


if __name__ == "__main__":
    unittest.main()
