"""Collect the effective native compiler and SDK versions on the build worker."""

import json
import os
import re
import subprocess
from pathlib import Path


def _run(*command):
    try:
        return subprocess.check_output(command, stderr=subprocess.STDOUT, text=True, errors="replace")
    except (OSError, subprocess.CalledProcessError):
        raise ValueError(f"Could not query {Path(command[0]).name} on the build worker") from None


def _version(name, report, prefix=""):
    # Tool banners can include the install path, target, environment and build IDs.
    match = re.search(rf"^{prefix}([0-9]+(?:\.[0-9]+)+)(?: |$)", report, re.MULTILINE)
    if not match:
        raise ValueError(f"Missing or invalid {name} version")
    return match[1]


def wallet_versions():
    # Read the verifier compiler's own report, even when several versions are cached.
    tinygo = Path(".local/exit-toolchain.txt").read_text(encoding="utf-8")
    return {
        "tinygo": _version("TinyGo", tinygo, "tinygo version "),
        "go": _version("Go", _run("go", "-C", "server", "env", "GOVERSION"), "go"),
        "node": _version("Node", _run("node", "--version"), "v"),
        "npm": _version("npm", _run("npm", "--version")),
        "librsvg": _version("librsvg", _run("rsvg-convert", "--version"), "rsvg-convert (?:version )?"),
    }


def native_versions(platform: str, cross: bool) -> tuple[str, dict[str, str]]:
    rust = _run("rustc", "-vV")
    tools = {
        "rustc": _version("rustc", rust, "rustc "),
        "cargo": _version("cargo", _run("cargo", "-V"), "cargo "),
    }
    if cross:
        target = {
            "windows": "x86_64-pc-windows-gnu",
            "macos": "aarch64-apple-darwin",
            "ios": "aarch64-apple-ios",
        }[platform]
    elif platform in ("ios", "android"):
        target = "aarch64-apple-ios" if platform == "ios" else "aarch64-linux-android"
    else:
        host = re.search(r"^host: ([a-z0-9_]+(?:-[a-z0-9_]+)+)$", rust, re.MULTILINE)
        if not host:
            raise ValueError("Could not identify the native Rust target")
        target = host[1]

    if platform == "linux":
        tools["cc"] = _version("cc", _run("cc", "-dumpfullversion", "-dumpversion"))
    elif platform == "windows" and cross:
        # Debian's MinGW reports its thread model in the version (e.g. 13-posix).
        # Keep the full identifier for the manifest's MinGW-specific validation.
        tools["mingw"] = _run("x86_64-w64-mingw32-gcc", "-dumpfullversion", "-dumpversion").strip()
    elif platform == "android":
        ndk = Path(os.environ["NDK_HOME"])
        clang = ndk / "toolchains/llvm/prebuilt/linux-x86_64/bin/clang"
        properties = (ndk / "source.properties").read_text(encoding="utf-8")
        tools["ndk"] = _version("NDK", properties, r"Pkg\.Revision *= *")
        tools["clang"] = _version("Clang", _run(clang, "--version"), r".*\bclang version ")
        javac = _run(Path(os.environ["JAVA_HOME"]) / "bin/javac", "-version")
        tools["jdk"] = _version("JDK", javac, "javac ")
    elif platform in ("ios", "macos"):
        sdk = "iPhoneOS" if platform == "ios" else "MacOSX"
        if cross:
            settings = Path(os.environ["ARKET_APPLE_SDK_DIR"]) / f"{sdk}.sdk" / "SDKSettings.json"
            sdk_version = json.loads(settings.read_text(encoding="utf-8"))["Version"]
            clang = _run("clang", "--version")
            tools["lld"] = _version("LLD", _run("ld64.lld", "--version"), r".*\bLLD ")
        else:
            sdk_version = _run("xcrun", "--sdk", sdk.lower(), "--show-sdk-version")
            clang = _run("xcrun", "clang", "--version")
            tools["xcode"] = _version("Xcode", _run("xcodebuild", "-version"), "Xcode ")
            if platform == "ios":
                swift = _run("xcrun", "swiftc", "--version")
                tools["swift"] = _version("Swift", swift, r".*\bSwift version ")
        tools["sdk"] = _version(sdk, sdk_version)
        tools["clang"] = _version("Clang", clang, r".*\bclang version ")
    return target, tools
