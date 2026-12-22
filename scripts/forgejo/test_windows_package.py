"""Exercise portable Windows package policy without a Windows toolchain."""

import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from windows_package import check_package, package

EXE = """ImageFileHeader {
  Machine: IMAGE_FILE_MACHINE_AMD64 (0x8664)
  Characteristics [ (0x22E)
    IMAGE_FILE_EXECUTABLE_IMAGE (0x2)
  ]
}
ImageOptionalHeader {
  Magic: 0x20B
}
Import {
  Name: KERNEL32.dll
}
"""
DLL = EXE.replace("  ]", "    IMAGE_FILE_DLL (0x2000)\n  ]")
WALLET = EXE + "Import {\n  Name: WebView2Loader.DLL\n}\n"


class WindowsPackageTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.stage = Path(tmp.name)
        self.reports = {"arket-desktop.exe": WALLET, "arti.exe": EXE, "WebView2Loader.dll": DLL}
        for name in self.reports:
            (self.stage / name).touch()

        def inspect(path, option):
            self.assertEqual(option, "--coff-imports")
            return self.reports[path.name]

        self.reader = self.enterContext(patch("windows_package.readobj", side_effect=inspect))

    def test_all_three_shipped_files_are_checked(self):
        output = self.stage / "package.zip"
        package(self.stage, output)
        with zipfile.ZipFile(output) as archive:
            self.assertCountEqual(archive.namelist(), self.reports)
            self.assertCountEqual(
                [call.args[0].name for call in self.reader.call_args_list], archive.namelist()
            )

    def test_failed_zip_check_does_not_publish(self):
        output = self.stage / "package.zip"
        with (
            patch.object(zipfile.ZipFile, "testzip", return_value="arti.exe"),
            self.assertRaisesRegex(ValueError, "CRC"),
        ):
            package(self.stage, output)
        self.assertFalse(output.exists())

    def test_image_type_architecture_and_imports(self):
        for name, report in (
            ("arti.exe", EXE.replace("AMD64", "ARM64")),
            ("arti.exe", EXE.replace("0x20B", "0x10B")),
            ("arti.exe", EXE.replace("IMAGE_FILE_EXECUTABLE_IMAGE", "IMAGE_FILE_DEBUG_STRIPPED")),
            ("arti.exe", DLL),
            ("WebView2Loader.dll", EXE),
            ("WebView2Loader.dll", DLL.split("Import {")[0]),
            ("arket-desktop.exe", EXE),
            ("arket-desktop.exe", WALLET.replace("KERNEL32.dll", r"C:\build\test.dll")),
        ):
            with (
                self.subTest(name=name, report=report),
                patch.dict(self.reports, {name: report}),
                self.assertRaises(ValueError),
            ):
                check_package(self.stage)

    def test_missing_webview_loader(self):
        (self.stage / "WebView2Loader.dll").unlink()
        with self.assertRaisesRegex(ValueError, "WebView2Loader"):
            check_package(self.stage)

    def test_unbundled_mingw_runtime_even_on_delay_load(self):
        for name, library in (
            ("arket-desktop.exe", "libstdc++-6.dll"),
            ("arti.exe", "LIBGCC_s_seh-1.dll"),
            ("WebView2Loader.dll", "libwinpthread-1.dll"),
        ):
            report = self.reports[name] + f"DelayImport {{\n  Name: {library}\n}}\n"
            with (
                self.subTest(name=name),
                patch.dict(self.reports, {name: report}),
                self.assertRaisesRegex(ValueError, "MinGW runtime"),
            ):
                check_package(self.stage)
