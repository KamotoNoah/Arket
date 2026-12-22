"""Check deployment settings on the unpacked Xcode IPA or mounted Tauri app."""

import argparse
import json
import platform
import plistlib
import re
import subprocess
from pathlib import Path

NATIVE = Path(__file__).resolve().parents[1] / "native"


def version(value):
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){0,2}", value):
        raise ValueError(f"Invalid Apple deployment version: {value}")
    parts = [int(part) for part in value.split(".")]
    return parts + [0] * (3 - len(parts))


def check_binary(path, target, minimum):
    arch = "arm64" if target == "ios" else platform.machine()
    arches = subprocess.check_output(["lipo", "-archs", path], text=True).split()
    if arches != [arch]:
        raise ValueError(f"{path.name} expected {arch}, found {arches}")

    # otool can show Mach-O platform numbers or names. An ARM64 simulator
    # binary has the same CPU as an iPhone but a different platform.
    report = subprocess.check_output(["otool", "-l", path], text=True)
    commands = re.findall(r"^\s*cmd\s+(LC_BUILD_VERSION|LC_VERSION_MIN_\w+)$", report, re.MULTILINE)
    platforms = re.findall(r"^\s*platform\s+(\S+)$", report, re.MULTILINE)
    versions = re.findall(r"^\s*minos\s+(\S+)$", report, re.MULTILINE)
    names = {"ios": ("ios", "2"), "macos": ("macos", "1")}[target]
    if commands != ["LC_BUILD_VERSION"] or len(platforms) != 1 or platforms[0].lower() not in names:
        raise ValueError(f"{path.name} expected a {target} binary, found platforms {platforms}")
    # The independently built Arti may support older systems than the wallet.
    # A newer SDK is fine. Only the minimum required runtime matters here.
    if len(versions) != 1:
        raise ValueError(f"{path.name} needs exactly one minimum OS version")
    if version(versions[0]) > version(minimum):
        raise ValueError(f"{path.name} needs {versions[0]}, incompatible with {target} {minimum}")
    print(f"Verified {path.name} for {target} {minimum} ({arch}, binary minimum {versions[0]})")


def check_bundle(root, target, configured):
    info = plistlib.loads((root / "Info.plist").read_bytes())
    minimum = info["MinimumOSVersion" if target == "ios" else "LSMinimumSystemVersion"]
    if version(minimum) != version(configured):
        raise ValueError(f"{root.name} declares {minimum} in Info.plist, expected {configured}")
    executable = info["CFBundleExecutable"]
    if target == "ios":
        if executable != root.stem:
            raise ValueError(f"Unexpected executable in {root.name}")
        check_binary(root / executable, target, minimum)
    else:
        check_binary(root / "MacOS" / executable, target, minimum)
        check_binary(root / "Resources" / "arti", target, minimum)


def verify(target, root):
    if target == "macos":
        config = json.loads((NATIVE / "tauri.macos.conf.json").read_text())
        check_bundle(root, target, config["bundle"]["macOS"]["minimumSystemVersion"])
        return

    # Ask the generated project for each target's effective setting. The
    # extension may have a deployment target distinct from the app's.
    settings = subprocess.check_output(
        [
            "xcodebuild",
            "-project",
            "Arket.xcodeproj",
            "-alltargets",
            "-configuration",
            "Release",
            "-sdk",
            "iphoneos",
            "-showBuildSettings",
            "-json",
        ],
        cwd=NATIVE / "ios",
        text=True,
    )
    targets = {
        row["target"]: row["buildSettings"]["IPHONEOS_DEPLOYMENT_TARGET"]
        for row in json.loads(settings)
        if row["target"] in ("Arket", "ArketShare")
    }
    check_bundle(root, target, targets["Arket"])
    check_bundle(root / "PlugIns" / "ArketShare.appex", target, targets["ArketShare"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=["ios", "macos"])
    parser.add_argument("root", type=Path, help="Unpacked Arket.app or mounted macOS Contents directory")
    args = parser.parse_args()
    verify(args.platform, args.root)
