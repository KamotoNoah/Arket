#!/usr/bin/env bash
# Experimental cross-build of the Rust component only. The Xcode build uses its own SDK.
set -euo pipefail
cd "$(dirname "$0")/../../native/ios"
export SDKROOT="${ARKET_DARWIN_SYSROOT:?Set ARKET_DARWIN_SYSROOT to the open-source Darwin header tree}"
test -f "$SDKROOT/usr/include/stdio.h"
export IPHONEOS_DEPLOYMENT_TARGET=17.0
export CC_aarch64_apple_ios=clang AR_aarch64_apple_ios=llvm-ar
# Keep machine code visible to LLVM's object and symbol tools.
export CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
export CARGO_TARGET_DIR="$HOME/.cache/arket-ci/ios-target"
cargo build --locked --manifest-path tor-native/Cargo.toml --release --target aarch64-apple-ios --lib
archive="$CARGO_TARGET_DIR/aarch64-apple-ios/release/libarti_mobile.a"
work=$(mktemp -d "$RUNNER_TEMP/ios.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
llvm-ar t "$archive" > "$work/members"
# Inspect this crate's objects only. Rust's precompiled standard library can
# contain bitcode from a different LLVM version.
mapfile -t objects < <(grep -E '^arti_mobile[^/]*\.rcgu\.o$' "$work/members")
(( ${#objects[@]} > 0 ))
(
  cd "$work"
  llvm-ar x "$archive" "${objects[@]}"
  file "${objects[0]}" | grep -F 'Mach-O 64-bit arm64 object'
  llvm-objdump --macho --private-headers "${objects[0]}" | grep -E 'platform +ios$'
  llvm-nm --extern-only --defined-only "${objects[@]}" > symbols
)
# Compare the API actually exported by the archive to Swift's bridging header.
grep -oE 'arti_mobile_[a-z_]+\(' App/arti_mobile.h | tr -d '(' | sort > "$work/expected"
test -s "$work/expected"
awk '/ T _arti_mobile_/ {print substr($NF,2)}' "$work/symbols" | sort > "$work/actual"
diff -u "$work/expected" "$work/actual"
echo "iOS ARM64 library matches the mobile header"
