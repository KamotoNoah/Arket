"""Check Mach-O package inputs without an Apple SDK."""

import struct
import tempfile
import unittest
from pathlib import Path

from apple_package import check_executable

MACOS, IOS, IOS_SIMULATOR = 1, 2, 7


def executable(platform, *, cpu=0x0100000C, signed=False):
    version = struct.pack("<6I", 0x32, 24, platform, 0, 0, 0)  # LC_BUILD_VERSION
    signature = struct.pack("<4I", 0x1D, 16, 0, 0) if signed else b""  # LC_CODE_SIGNATURE
    commands = version + signature
    header = struct.pack("<8I", 0xFEEDFACF, cpu, 0, 2, 1 + int(signed), len(commands), 0, 0)
    return header + commands


class ApplePackageTests(unittest.TestCase):
    def check(self, target, data):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "Arket"
            path.write_bytes(data)
            check_executable(path, target)

    def test_device_executables(self):
        self.check("ios", executable(IOS))
        self.check("macos", executable(MACOS))
        self.check("macos", executable(MACOS, signed=True))

    def test_ios_must_be_unsigned(self):
        with self.assertRaisesRegex(ValueError, "unsigned"):
            self.check("ios", executable(IOS, signed=True))

    def test_rejects_wrong_platform_architecture_and_truncation(self):
        for case, target, data in (
            ("simulator", "ios", executable(IOS_SIMULATOR)),
            ("desktop on iOS", "ios", executable(MACOS)),
            ("iOS on desktop", "macos", executable(IOS)),
            ("x86_64", "macos", executable(MACOS, cpu=0x01000007)),
            ("truncated load command", "ios", executable(IOS)[:-1]),
        ):
            with self.subTest(case=case), self.assertRaises(ValueError):
                self.check(target, data)
