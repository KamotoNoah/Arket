"""Bind a native package to its build inputs, including across the APK signing job."""

import argparse
import hashlib
import json
import os
import re
import shutil
from pathlib import Path

WALLET_TOOLS = {"go", "tinygo", "node", "npm", "librsvg"}
# Portable ZIPs use different toolchains from the hosted installers.
TARGETS = {
    "linux": ({"x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"}, {"cc"}),
    "windows": ({"x86_64-pc-windows-msvc"}, set()),
    "macos": ({"x86_64-apple-darwin", "aarch64-apple-darwin"}, {"sdk", "clang", "xcode"}),
    "ios": ({"aarch64-apple-ios"}, {"sdk", "clang", "xcode", "swift"}),
    "android": ({"aarch64-linux-android"}, {"ndk", "clang", "jdk"}),
}
CROSS_TARGETS = {
    "windows": ({"x86_64-pc-windows-gnu"}, {"mingw"}),
    "macos": ({"aarch64-apple-darwin"}, {"sdk", "clang", "lld"}),
    "ios": ({"aarch64-apple-ios"}, {"sdk", "clang", "lld", "swift"}),
}


def source():
    network, commit = os.environ["TARGET_NETWORK"], os.environ["GITHUB_SHA"]
    if network not in ("mainnet", "mutinynet") or not re.fullmatch("[a-f0-9]{40}", commit):
        raise ValueError("Invalid source revision or network")
    return {"network": network, "commit": commit}


def lockfiles(platform):
    paths = {"package-lock.json", "server/go.mod", "server/go.sum"}
    paths.add("native/ios/tor-native/Cargo.lock" if platform == "ios" else "native/Cargo.lock")
    if platform in ("android", "macos", "windows"):
        paths.add("native/cli/package-lock.json")
    return paths


def digest(path):
    if path.is_symlink() or not path.is_file() or not path.stat().st_size:
        raise ValueError(f"Missing or invalid build input: {path.name}")
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def manifest(package, name, platform, target, tools, inputs, *, cross=False, unsigned=False):
    targets, required = (CROSS_TARGETS if cross else TARGETS)[platform]
    expected = lockfiles(platform) | {"assets.tgz"}
    if platform == "android" and not unsigned:
        expected.add("unsigned.apk")
    if platform == "ios" and cross:
        expected.add("swift.sha256")
    if not isinstance(target, str) or target not in targets:
        raise ValueError("Unexpected native target")
    if not isinstance(tools, dict) or tools.keys() != WALLET_TOOLS | {"cargo", "rustc"} | required:
        raise ValueError("Unexpected native toolchain")
    if not isinstance(inputs, dict) or inputs.keys() != expected:
        raise ValueError("Unexpected native build inputs")
    for tool, version in tools.items():
        pattern = r"[0-9]+(?:\.[0-9]+)+"
        if tool == "mingw":
            pattern += r"|[0-9]+(?:\.[0-9]+)*-(?:posix|win32)"
        if not isinstance(version, str) or not re.fullmatch(pattern, version):
            raise ValueError("Invalid build tool version")
    if any(not isinstance(v, str) or not re.fullmatch("[a-f0-9]{64}", v) for v in inputs.values()):
        raise ValueError("Invalid build input digest")
    if not re.fullmatch(r"[A-Za-z0-9_.+() -]+", name):
        raise ValueError("Invalid package filename")
    return {
        "schema": 1, **source(), "platform": platform, "target": target,
        "package": name, "sha256": digest(package), "tools": tools, "inputs": inputs,
    }


def encode(build):
    return (json.dumps(build, sort_keys=True, indent=2) + "\n").encode()


def checksums(build):
    checksum = hashlib.sha256(encode(build)).hexdigest()
    return f"{build['sha256']}  {build['package']}\n{checksum}  BUILD.json\n".encode()


def validate(package, platform, *, unsigned=False):
    # Reconstruct from the actual bytes and the current job. Reject extra
    # fields, duplicate JSON keys and metadata from a different matrix entry.
    raw = package.with_name("BUILD.json").read_bytes()
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("Invalid BUILD.json")
    expected = manifest(package, package.name, platform, data["target"], data["tools"],
                        data["inputs"], unsigned=unsigned)
    if raw != encode(expected):
        raise ValueError("BUILD.json does not match the package or source")
    return expected


def publish(package, out, build):
    out.mkdir()
    shutil.move(package, out / build["package"])
    (out / "BUILD.json").write_bytes(encode(build))
    (out / "COMMIT").write_bytes((build["commit"] + "\n").encode())
    (out / "SHA256SUMS").write_bytes(checksums(build))


def finish_android(directory, signed, out):
    build = validate(directory / "arket-arm64-unsigned.apk", "android", unsigned=True)
    name = f"arket-{build['network']}-arm64.apk"
    inputs = {**build["inputs"], "unsigned.apk": build["sha256"]}
    publish(signed, out, manifest(signed, name, "android", build["target"], build["tools"], inputs))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("unsigned", type=Path)
    parser.add_argument("signed", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    finish_android(args.unsigned, args.signed, args.output)
