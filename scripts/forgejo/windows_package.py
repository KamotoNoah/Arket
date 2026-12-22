"""Check the stripped Windows binaries before creating the portable test ZIP."""

import argparse
import re
import tempfile
import zipfile
from pathlib import Path

from llvm import readobj


def check_package(stage):
    binaries = [stage / name for name in ("arket-desktop.exe", "arti.exe", "WebView2Loader.dll")]
    for path in binaries:
        if not path.is_file() or path.is_symlink():
            raise ValueError(f"Missing or invalid Windows package input: {path.name}")
        report = readobj(path, "--coff-imports")
        flags = re.findall(r"^ +(IMAGE_FILE_\w+) ", report, re.MULTILINE)
        if (
            re.findall(r"^ +Machine: (\w+)", report, re.MULTILINE) != ["IMAGE_FILE_MACHINE_AMD64"]
            or not re.search(r"^ +Magic: 0x20[Bb]$", report, re.MULTILINE)
            or "IMAGE_FILE_EXECUTABLE_IMAGE" not in flags
            or ("IMAGE_FILE_DLL" in flags) != (path.suffix == ".dll")
        ):
            raise ValueError(f"Expected a Windows x64 PE32+ {path.suffix} image: {path.name}")

        # Both normal and delay-loaded DLLs have a Name field. Windows resolves
        # them case-insensitively. System DLLs can vary with the toolchain.
        imports = [name.lower() for name in re.findall(r"^ +Name: (.+)$", report, re.MULTILINE)]
        if not imports:
            raise ValueError(f"No DLL imports reported for {path.name}")
        for dll in imports:
            if any(c in dll for c in "/\\:"):
                raise ValueError(f"Unexpected DLL import path in {path.name}")
            if dll.startswith(("libgcc", "libstdc", "libwinpthread")):
                raise ValueError(f"{path.name} requires an unbundled MinGW runtime: {dll}")
        if path.name == "arket-desktop.exe" and "webview2loader.dll" not in imports:
            raise ValueError("Expected arket-desktop.exe to import WebView2Loader.dll")
    return binaries


def package(stage, output):
    binaries = check_package(stage)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        bundle = Path(tmp) / "windows.zip"
        with zipfile.ZipFile(bundle, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for binary in binaries:
                archive.write(binary, binary.name)
        with zipfile.ZipFile(bundle) as archive:
            if archive.namelist() != [binary.name for binary in binaries] or archive.testzip() is not None:
                raise ValueError("Windows ZIP failed the file list or CRC check")
        bundle.replace(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    package(args.stage, args.output)
    print(f"Verified Windows x64 binaries, DLL imports and ZIP contents in {args.output.name}")
