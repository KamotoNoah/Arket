"""Install missing SDK packages. Never cache AVDs, licenses or signing state."""
import os
import subprocess
import sys
from pathlib import Path

NDK = "28.2.13676358"
IMAGE = "system-images;android-35;google_apis;x86_64"
# The emulator and system image are rolling packages. Bump when refreshing them.
DEVICE_KEY = "emulator-android-35-google_apis-x86_64-v1"


def packages(root, component):
    if component == "device":
        image = root / IMAGE.replace(";", "/")
        return {
            "emulator": os.access(root / "emulator/emulator", os.X_OK),
            IMAGE: (image / "system.img").is_file() and (image / "package.xml").is_file(),
        }

    tools = root / "build-tools/36.0.0"
    ndk = root / "ndk" / NDK
    llvm = ndk / "toolchains/llvm/prebuilt/linux-x86_64/bin"
    return {
        f"ndk;{NDK}": (ndk / "source.properties").is_file() and
        all(os.access(llvm / name, os.X_OK) for name in
            ("aarch64-linux-android24-clang", "x86_64-linux-android24-clang", "llvm-readelf")),
        "build-tools;36.0.0": all(os.access(tools / name, os.X_OK) for name in ("aapt2", "apksigner", "zipalign")),
        "platforms;android-36": (root / "platforms/android-36/android.jar").is_file(),
        "platforms;android-37.0": (root / "platforms/android-37.0/android.jar").is_file(),
    }


def plan(root, component, output):
    # GitHub supplies the platforms and build-tools. Only cache large inputs
    # missing from its image, using their exact SDK directories.
    state = packages(root, component)
    cached = list(state) if component == "device" else [f"ndk;{NDK}"]
    print("key=" + (DEVICE_KEY if component == "device" else f"ndk-{NDK}"), file=output)
    print("missing=" + str(any(not state[name] for name in cached)).lower(), file=output)
    print("paths<<SDK", file=output)
    for name in cached:
        print(root / name.replace(";", "/"), file=output)
    print("SDK", file=output)


def install(root, component):
    missing = [name for name, present in packages(root, component).items() if not present]
    if missing:
        manager = root / "cmdline-tools/latest/bin/sdkmanager"
        subprocess.run([manager, *missing], check=True)
        for name, present in packages(root, component).items():
            if not present:
                raise SystemExit(f"Android SDK package missing or incomplete after install: {name}")


if __name__ == "__main__":
    command, component = sys.argv[1:]
    if component not in ("build", "device"):
        raise SystemExit("Expected build or device")
    root = Path(os.environ["ANDROID_HOME"])
    if command == "plan":
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            plan(root, component, output)
    elif command == "install":
        install(root, component)
    else:
        raise SystemExit("Expected plan or install")
