#!/usr/bin/env bash
# Build only the portable test bundle. NSIS and the registry checks stay on Windows.
set -euo pipefail
cd "$(dirname "$0")/../../native"
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc
export CARGO_TARGET_DIR="$HOME/.cache/arket-ci/windows-target"
target=x86_64-pc-windows-gnu
cargo build --locked --release --target "$target" --bin arket-desktop
release="$CARGO_TARGET_DIR/$target/release"
stage=$(mktemp -d "$RUNNER_TEMP/windows.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cp "$release/arket-desktop.exe" "$release/WebView2Loader.dll" tools/bin/arti.exe "$stage/"
# MinGW uses the dynamic WebView2 loader, unlike the MSVC build.
for binary in "$stage"/*; do
  file "$binary" | grep -E 'PE32\+ executable.*x86-64'
  x86_64-w64-mingw32-objdump -p "$binary" > "$RUNNER_TEMP/imports"
  if grep -Ei 'DLL Name: (libgcc|libstdc|libwinpthread)' "$RUNNER_TEMP/imports"; then
    echo "Missing MinGW runtime dependency in $binary" >&2
    exit 1
  fi
done
x86_64-w64-mingw32-strip "$stage/arket-desktop.exe" "$stage/arti.exe"
cd ..
mkdir packages
zip="arket-$NETWORK-windows-x64-test.zip"
python3 -m zipfile -c "packages/$zip" "$stage"/*
cd packages
printf '%s\n' "$GITHUB_SHA" > COMMIT
sha256sum "$zip" > SHA256SUMS
