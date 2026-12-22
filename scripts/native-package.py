"""Collect exactly one CI package and bind it to the checked-out revision."""

import argparse
import hashlib
import os
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument(
    "--test-package", action="store_true", help="Collect a Linux cross-build or disposable APK"
)
args = parser.parse_args()
platform = os.environ["TARGET_PLATFORM"]
network = os.environ["TARGET_NETWORK"]
if network not in ("mainnet", "mutinynet"):
    raise SystemExit("Unknown package network")

if args.test_package:
    source = {
        "windows": "windows-x64-test.zip",
        "macos": "macos-arm64-test.zip",
        "ios": "unsigned.ipa",
        "android": "arm64.apk",
    }[platform]
    package = Path(source)
    name = f"arket-{network}-{source}"
else:
    pattern = {
        "windows": "native/target/release/bundle/nsis/*.exe",
        "macos": "native/target/release/bundle/dmg/*.dmg",
        "ios": "native/ios/build/*.ipa",
        "linux": "arket-linux.tar.gz",
    }[platform]
    packages = list(Path(".").glob(pattern))
    if len(packages) != 1:
        raise SystemExit("Expected one installed package")
    package = packages[0]
    name = f"{network}-{package.name}"

if package.is_symlink() or not package.is_file() or not package.stat().st_size:
    raise SystemExit("Missing or invalid native package")
with package.open("rb") as file:
    digest = hashlib.file_digest(file, "sha256").hexdigest()
out = Path("packages")
out.mkdir()
package.rename(out / name)
(out / "COMMIT").write_bytes((os.environ["GITHUB_SHA"] + "\n").encode())
(out / "SHA256SUMS").write_bytes(f"{digest}  {name}\n".encode())
