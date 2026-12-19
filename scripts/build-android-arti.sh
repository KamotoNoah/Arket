#!/usr/bin/env bash
# Reproduce the stock Arti arm64 executable used by the Android build.
set -euo pipefail
source "$(dirname "$0")/native-web.sh"
export ARKET_ARTIFACTS
ARKET_ARTIFACTS=$(node "$(dirname "$0")/artifact-root.mjs")
artifacts=$ARKET_ARTIFACTS
: "${NDK_HOME:?Set NDK_HOME to the installed Android NDK}"
version=2.7.0
mkdir -p "$artifacts"/{tmp,native-cargo,android-arti-target,android-arti-source,native-android}
exec 9>"$artifacts/android-arti.lock"
flock -n 9 || { echo 'Another Android Arti build is running.' >&2; exit 1; }
export TMPDIR="$artifacts/tmp" CARGO_HOME="$artifacts/native-cargo" CARGO_TARGET_DIR="$artifacts/android-arti-target"
tools="$NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
clang="$tools/aarch64-linux-android24-clang"
[[ -x "$clang" ]] || { echo 'Android arm64 NDK compiler unavailable.' >&2; exit 1; }
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$clang" CC_aarch64_linux_android="$clang" AR_aarch64_linux_android="$tools/llvm-ar"
# Cargo verifies the published crate and resolves only its published lockfile.
cargo info "arti@$version" --registry crates-io >/dev/null
shopt -s nullglob
sources=("$CARGO_HOME"/registry/src/index.crates.io-*/"arti-$version")
[[ ${#sources[@]} == 1 && -f ${sources[0]}/Cargo.lock ]] || { echo 'Missing locked Arti source.' >&2; exit 1; }
source_dir="$artifacts/android-arti-source"
rsync -a --delete "${sources[0]}/" "$source_dir/"
flags=$(cd "$source_dir" && native_path_flags)
cargo --config "target.'cfg(target_os = \"android\")'.rustflags=$flags" rustc --manifest-path "$source_dir/Cargo.toml" --locked --release --target aarch64-linux-android \
  --no-default-features --features tokio,rustls-ring,static-sqlite,compression,harden,onion-service-client,hsc \
  --bin arti -- -C link-arg=-Wl,-z,max-page-size=16384
binary="$CARGO_TARGET_DIR/aarch64-linux-android/release/arti"
stage=$(mktemp -d "$artifacts/native-android/.arti.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
"$tools/llvm-strip" --strip-unneeded -o "$stage/arti" "$binary"
"$tools/llvm-readelf" -l "$stage/arti" | awk '$1=="LOAD" {n++;if ($NF!="0x4000") bad++} END{exit (!n||bad)}'
verify_native_paths "$stage/arti" "$source_dir"
mv -f -- "$stage/arti" "$artifacts/native-android/arti"
printf 'Android Arti: %s/native-android/arti\n' "$artifacts"
