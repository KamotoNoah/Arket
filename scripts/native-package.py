"""Collect a single native package and carry its build inputs across CI jobs."""

import argparse
import json
import os
import re
import sys
from pathlib import Path

from native_toolchain import native_versions, wallet_versions

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / ".github/actions/signed-artifact"))
from native_manifest import digest, encode, finish_android, lockfiles, manifest, publish, source

WALLET = Path(".local/native-build.json")


def describe(package, name, platform, *, cross=False, unsigned=False):
    temp = Path(os.environ["RUNNER_TEMP"])
    wallet = json.loads(WALLET.read_bytes())
    if any(wallet.get(key) != value for key, value in source().items()):
        raise ValueError("Wallet assets belong to another revision or network")
    inputs = {path: digest(Path(path)) for path in lockfiles(platform)}
    inputs["assets.tgz"] = digest(temp / "assets/assets.tgz")
    target, tools = native_versions(platform, cross)
    if cross and platform == "ios":
        objects = temp / "apple/swift.sha256"
        header = objects.read_text(encoding="utf-8").partition("\n")[0]
        compiler = re.fullmatch(r"# swift ([0-9.]+) sdk ([0-9.]+)", header)
        if not compiler or compiler[2] != tools["sdk"]:
            raise ValueError("Swift objects do not match the linker SDK")
        tools["swift"] = compiler[1]
        inputs["swift.sha256"] = digest(objects)
    return manifest(package, name, platform, target, wallet["tools"] | tools, inputs,
                    cross=cross, unsigned=unsigned)


def record_android():
    package = Path(os.environ["RUNNER_TEMP"]) / "unsigned/arket-arm64-unsigned.apk"
    build = describe(package, package.name, "android", unsigned=True)
    package.with_name("BUILD.json").write_bytes(encode(build))


def collect(platform, test_package=False):
    out = Path("packages")
    network = source()["network"]
    if platform == "android":
        finish_android(Path(os.environ["RUNNER_TEMP"]) / "unsigned", Path("arm64.apk"), out)
        return
    if test_package:
        package = Path({
            "windows": "windows-x64-test.zip",
            "macos": "macos-arm64-test.zip",
            "ios": "unsigned.ipa",
        }[platform])
        name = f"arket-{network}-{package.name}"
    else:
        pattern = {
            "windows": "native/target/release/bundle/nsis/*.exe",
            "macos": "native/target/release/bundle/dmg/*.dmg",
            "ios": "native/ios/build/*.ipa",
            "linux": "arket-linux.tar.gz",
        }[platform]
        packages = list(Path(".").glob(pattern))
        if len(packages) != 1:
            raise ValueError("Expected one installed package")
        package = packages[0]
        # Keep the signed filename stable when GitHub stores the release asset.
        name = f"{network}-{package.name}".replace(" ", "-")
    publish(package, out, describe(package, name, platform, cross=test_package))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--assets", action="store_true", help="Record the wallet toolchain before transfer")
    mode.add_argument("--unsigned-android", action="store_true", help="Record the unsigned APK before signing")
    mode.add_argument("--test-package", action="store_true", help="Collect a cross-build or disposable APK")
    args = parser.parse_args()
    if args.assets:
        WALLET.write_bytes(encode({**source(), "tools": wallet_versions()}))
    elif args.unsigned_android:
        record_android()
    else:
        collect(os.environ["TARGET_PLATFORM"], args.test_package)
