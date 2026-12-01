#!/usr/bin/env bash
# Build an isolated Linux Tauri preview. The browser preview is not an input or destination.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
export ARKET_ARTIFACTS
ARKET_ARTIFACTS=$(node "$repo/scripts/artifact-root.mjs")
artifacts=$ARKET_ARTIFACTS
[[ $# -le 1 ]] || { echo 'Usage: bash scripts/native-linux.sh [descriptor.json]' >&2; exit 2; }
if [[ $# == 1 ]]; then bootstrap=$(realpath -e "$1"); else bootstrap=$(node "$repo/scripts/artifact-root.mjs" --descriptor); fi
source_dir="$artifacts/native-linux-source"
exec 9>"$artifacts/native-build.lock"
flock -n 9 || { echo 'Another native build is running.' >&2; exit 1; }
source "$repo/scripts/native-web.sh"
prepare_native_web "$bootstrap" "$source_dir"
cargo build --locked --release --manifest-path native/Cargo.toml
verify_coordinated_descriptor "$bootstrap" "$source_dir"
out="$CARGO_TARGET_DIR/release/arket-desktop"
if [[ -n "${ARKET_NATIVE_OUTPUT_DIR:-}" ]]; then
  install -m 755 "$out" "$ARKET_NATIVE_OUTPUT_DIR/arket-desktop"
  out="$ARKET_NATIVE_OUTPUT_DIR/arket-desktop"
fi
printf 'Linux build: %s\n' "$out"
