"""Exercise the Apple package checks with small Mach-O files, without Apple SDKs."""

import shutil
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from apple_package import check_executable

MACOS, IOS, IOS_SIMULATOR = 1, 2, 7


def executable(
    platform,
    *,
    cpu=0x0100000C,
    kind=2,
    signed=False,
    minimum=17,
    library="/usr/lib/libSystem.B.dylib",
    rpath=None,
):
    def string_command(command, text, *extra):
        start = 12 + 4 * len(extra)
        size = (start + len(text) + 8) & ~7
        return (
            struct.pack("<3I", command, size, start)
            + struct.pack(f"<{len(extra)}I", *extra)
            + text.encode().ljust(size - start, b"\0")
        )

    commands = [
        struct.pack("<6I", 0x32, 24, platform, minimum << 16, 26 << 16, 0),  # LC_BUILD_VERSION
        string_command(0xC, library, 0, 0, 0),  # LC_LOAD_DYLIB
    ]
    if signed:
        commands.append(struct.pack("<4I", 0x1D, 16, 0, 0))  # LC_CODE_SIGNATURE
    if rpath:
        commands.append(string_command(0x8000001C, rpath))  # LC_RPATH
    data = b"".join(commands)
    return struct.pack("<8I", 0xFEEDFACF, cpu, 0, kind, len(commands), len(data), 0, 0) + data


class ApplePackageTests(unittest.TestCase):
    def test_missing_inspector_fails_packaging(self):
        with patch.dict("os.environ", PATH=""), self.assertRaisesRegex(ValueError, "Install llvm-readobj"):
            check_executable(Path("Arket"), "ios", "17.0")


# The general Forgejo adapter suite also runs on workers without cross toolchains.
@unittest.skipUnless(shutil.which("llvm-readobj") and shutil.which("llvm-objdump"), "requires LLVM tools")
class AppleExecutableTests(unittest.TestCase):
    def check(self, target, data):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "Arket"
            path.write_bytes(data)
            check_executable(path, target, "17.0" if target == "ios" else "14.0")

    def test_device_executables(self):
        self.check("ios", executable(IOS, rpath="/usr/lib/swift"))
        self.check("macos", executable(MACOS, minimum=14))
        self.check("macos", executable(MACOS, minimum=14, signed=True))

    def test_ios_must_be_unsigned(self):
        with self.assertRaisesRegex(ValueError, "unsigned"):
            self.check("ios", executable(IOS, signed=True))

    def test_rejects_wrong_platform_architecture_and_truncation(self):
        for case, target, data in (
            ("simulator", "ios", executable(IOS_SIMULATOR)),
            ("desktop on iOS", "ios", executable(MACOS)),
            ("iOS on desktop", "macos", executable(IOS, minimum=14)),
            ("x86_64", "macos", executable(MACOS, minimum=14, cpu=0x01000007)),
            ("object", "ios", executable(IOS, kind=1)),
            ("truncated load command", "ios", executable(IOS)[:-1]),
        ):
            with self.subTest(case=case), self.assertRaises(ValueError):
                self.check(target, data)

    def test_checks_deployment_version_independently_of_sdk(self):
        for platform, target, version in ((IOS, "ios", 18), (MACOS, "macos", 13)):
            with self.subTest(target=target), self.assertRaisesRegex(ValueError, "Info.plist"):
                self.check(target, executable(platform, minimum=version))

    def test_rejects_unbundled_libraries_and_local_search_paths(self):
        for options in (
            {"library": "/opt/sdk/custom.dylib"},
            {"library": "@rpath/private.dylib"},
            {"library": "/usr/lib/../../tmp/private.dylib"},
            {"rpath": "/tmp/staging"},
        ):
            with self.subTest(options=options), self.assertRaisesRegex(ValueError, "library path"):
                self.check("ios", executable(IOS, **options))
