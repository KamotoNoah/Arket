#!/usr/bin/env bash
# Build only the portable test bundle. NSIS and the registry checks stay on Windows.
set -euo pipefail
cd "$(dirname "$0")/../../native"
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc
export CARGO_TARGET_DIR="$HOME/.cache/arket-ci/windows-target"
target=x86_64-pc-windows-gnu
bash ../scripts/native-ci.sh arti --target "$target"
cargo build --locked --release --target "$target" --bin arket-desktop
release="$CARGO_TARGET_DIR/$target/release"
stage=$(mktemp -d "$RUNNER_TEMP/windows.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cp "$release/arket-desktop.exe" "$release/WebView2Loader.dll" tools/bin/arti.exe "$stage/"
x86_64-w64-mingw32-strip "$stage/arket-desktop.exe" "$stage/arti.exe"
cd ..
python3 -B scripts/forgejo/windows_package.py "$stage" windows-x64-test.zip
