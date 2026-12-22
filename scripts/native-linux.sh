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
node scripts/native-edition.mjs "$(node -p "require('./.local/native-web/service.json').network")" linux
build_linux_desktop
verify_coordinated_descriptor "$bootstrap" "$source_dir"
out="$CARGO_TARGET_DIR/release/arket-desktop"
if [[ -n "${ARKET_NATIVE_OUTPUT_DIR:-}" ]]; then
  install -m 755 "$out" "$ARKET_NATIVE_OUTPUT_DIR/arket-desktop"
  install -m 755 "$CARGO_TARGET_DIR/release/arti" "$ARKET_NATIVE_OUTPUT_DIR/arti"
  install -m 755 native/install-links.sh "$ARKET_NATIVE_OUTPUT_DIR/install-links.sh"
  install -m 644 native/icons/icon.png "$ARKET_NATIVE_OUTPUT_DIR/arket-icon.png"
  out="$ARKET_NATIVE_OUTPUT_DIR/arket-desktop"
fi
printf 'Linux build: %s\n' "$out"
