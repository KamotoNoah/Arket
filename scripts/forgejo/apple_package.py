"""Assemble and verify cross-compiled macOS test bundles and unsigned iPhone IPAs."""

import argparse
import base64
import hashlib
import io
import json
import os
import plistlib
import shutil
import struct
import subprocess
import tempfile
import zipfile
from pathlib import Path

import yaml

APP = "Payload/Arket.app"
SHARE = f"{APP}/PlugIns/ArketShare.appex"
WEB = Path(".local/native-web")


def check_executable(path, platform):
    # Apple Silicon linkers can embed an ad hoc signature. Accept it for testing.
    with path.open("rb") as binary:
        magic, cpu, _, kind, count, remaining, _, _ = struct.unpack("<8I", binary.read(32))
        if (magic, cpu, kind) != (0xFEEDFACF, 0x0100000C, 2) or remaining > path.stat().st_size - 32:
            raise ValueError(f"Expected an ARM64 Mach-O executable: {path.name}")
        platforms = []
        for _ in range(count):
            start = binary.tell()
            command, size = struct.unpack("<II", binary.read(8))
            if not 8 <= size <= remaining or (command == 0x32 and size < 24):
                raise ValueError(f"Invalid Mach-O load command: {path.name}")
            if command == 0x1D and platform == "ios":
                raise ValueError(f"Expected an unsigned executable: {path.name}")
            if command == 0x32:  # LC_BUILD_VERSION
                platforms.append(struct.unpack("<I", binary.read(4))[0])
            binary.seek(start + size)
            remaining -= size
        if remaining or platforms != [{"macos": 1, "ios": 2}[platform]]:
            raise ValueError(f"Expected a {platform} executable: {path.name}")


def icons():
    # Use loose iPhone icons for the test build. App Store catalogs require actool.
    png = base64.b64encode(Path("native/icons/AppIcon.png").read_bytes())
    svg = (
        b'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
        b'width="1024" height="1024"><image width="1024" height="1024" xlink:href="data:image/png;base64,'
        + png
        + b'"/></svg>'
    )
    for scale in (2, 3):
        command = ["rsvg-convert", "--width", str(60 * scale), "--background-color", "#121214"]
        yield f"{APP}/AppIcon60x60@{scale}x.png", subprocess.check_output(command, input=svg)


def ios_files(wallet, sidecar, bundle, label, version):
    targets = yaml.safe_load(Path("native/ios/project.yml").read_text())["targets"]
    for page in ("connection.html", "index.html"):
        if not (WEB / page).is_file():
            raise ValueError(f"Missing native web page: {page}")
    binaries = {f"{APP}/Arket": wallet, f"{SHARE}/ArketShare": sidecar}
    files = dict(icons())
    for name, root, package in (("Arket", APP, "APPL"), ("ArketShare", SHARE, "XPC!")):
        target = targets[name]
        info = target["info"]["properties"]
        identifier = target["settings"]["PRODUCT_BUNDLE_IDENTIFIER"]
        expected = bundle if root == APP else bundle + ".share"
        if identifier != expected or info["CFBundleDisplayName"] != label:
            raise ValueError(f"Expected iOS edition {label} before packaging")
        info.update(
            CFBundleIdentifier=identifier,
            CFBundleName=name,
            CFBundleExecutable=name,
            CFBundlePackageType=package,
            CFBundleInfoDictionaryVersion="6.0",
            CFBundleShortVersionString=version,
            CFBundleVersion=os.environ.get("GITHUB_RUN_NUMBER") or "1",
            CFBundleSupportedPlatforms=["iPhoneOS"],
            MinimumOSVersion=target["deploymentTarget"],
            UIDeviceFamily=[1],
            LSRequiresIPhoneOS=True,
        )
        if root == APP:
            info["CFBundleIcons"] = {"CFBundlePrimaryIcon": {"CFBundleIconFiles": ["AppIcon60x60"]}}
        else:
            extension = info["NSExtension"]
            principal = extension["NSExtensionPrincipalClass"].replace("$(PRODUCT_MODULE_NAME)", name)
            if (
                principal != "ArketShare.ShareController"
                or extension["NSExtensionPointIdentifier"] != "com.apple.share-services"
            ):
                raise ValueError("Review the share extension entry point")
            extension["NSExtensionPrincipalClass"] = principal
        files[f"{root}/Info.plist"] = plistlib.dumps(info, fmt=plistlib.FMT_BINARY)

    files[f"{APP}/notice-content.json"] = Path("native/notice-content.json")
    for path in sorted(WEB.rglob("*")):
        if path.is_symlink() or path.name in {"embedded.mobileprovision", "_CodeSignature"}:
            raise ValueError(f"Unexpected web resource: {path}")
        if path.is_file():
            files[f"{APP}/WebApp/{path.relative_to(WEB)}"] = path
    csp = json.loads(Path("native/tauri.conf.json").read_text())["app"]["security"]["csp"]
    files[f"{APP}/WebApp/native-csp.txt"] = (csp + "\n").encode()
    return binaries, files


def macos_files(wallet, sidecar, identifier, name, version):
    config = json.loads(Path("native/tauri.conf.json").read_text())
    bundle = json.loads(Path("native/tauri.macos.conf.json").read_text())["bundle"]
    if config["identifier"] != identifier or config["productName"] != name:
        raise ValueError(f"Expected macOS edition {name} before packaging")
    info = plistlib.loads(Path("native/Info.plist").read_bytes())
    if set(info["CFBundleURLTypes"][0]["CFBundleURLSchemes"]) != {"bitcoin", "lightning", "ark"}:
        raise ValueError("Review the macOS payment URL schemes")
    info.update(
        CFBundleIdentifier=config["identifier"],
        CFBundleDisplayName=name,
        CFBundleName=name,
        CFBundleExecutable="arket-desktop",
        CFBundleIconFile="icon.icns",
        CFBundlePackageType="APPL",
        CFBundleInfoDictionaryVersion="6.0",
        CFBundleShortVersionString=version,
        CFBundleVersion=version,
        LSMinimumSystemVersion=bundle["macOS"]["minimumSystemVersion"],
        NSHighResolutionCapable=True,
    )
    root = f"{name}.app/Contents"
    binaries = {f"{root}/MacOS/arket-desktop": wallet, f"{root}/Resources/arti": sidecar}
    resources = {
        f"{root}/Info.plist": plistlib.dumps(info),
        f"{root}/Resources/icon.icns": Path("native") / bundle["icon"][0],
    }
    return binaries, resources


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=["macos", "ios"])
    parser.add_argument("wallet", type=Path)
    parser.add_argument("companion", type=Path, help="Arti on macOS or the share extension on iOS")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    for binary in (args.wallet, args.companion):
        check_executable(binary, args.platform)
    version = json.loads(Path("package.json").read_text())["version"]
    network = json.loads((WEB / "service.json").read_text())["network"]
    identifier, label = {
        "mainnet": ("org.arket.mainnet", "Arket Mainnet"),
        "mutinynet": ("org.arket.wallet", "Arket"),
    }[network]
    if network != os.environ["TARGET_NETWORK"]:
        raise ValueError("The web assets belong to another network")
    prepare = ios_files if args.platform == "ios" else macos_files
    binaries, resources = prepare(args.wallet, args.companion, identifier, label, version)
    files = binaries | resources
    with tempfile.TemporaryDirectory(dir=args.output.parent) as tmp:
        archive = Path(tmp) / "bundle.zip"
        with zipfile.ZipFile(archive, "w") as ipa:
            for name, source in files.items():
                entry = zipfile.ZipInfo(name)
                entry.compress_type = zipfile.ZIP_DEFLATED
                entry.external_attr = (0o100755 if name in binaries else 0o100644) << 16
                with ipa.open(entry, "w") as dest, open_source(source) as src:
                    shutil.copyfileobj(src, dest)
        with zipfile.ZipFile(archive) as ipa:
            for name, source in files.items():
                with ipa.open(name) as packed, open_source(source) as src:
                    if (
                        hashlib.file_digest(packed, "sha256").digest()
                        != hashlib.file_digest(src, "sha256").digest()
                    ):
                        raise ValueError(f"Package content mismatch: {name}")
                if name in binaries and ipa.getinfo(name).external_attr >> 16 != 0o100755:
                    raise ValueError(f"Missing executable permissions: {name}")
        archive.replace(args.output)
    print(f"Verified {len(files)} files in {args.output.name}")


def open_source(source):
    return io.BytesIO(source) if isinstance(source, bytes) else source.open("rb")


if __name__ == "__main__":
    main()
