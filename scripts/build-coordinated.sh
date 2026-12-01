#!/usr/bin/env bash
# Build one private Mutinynet set from the current checkout, including uncommitted source.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
[[ $# == 4 ]] || {
  echo 'Usage: bash scripts/build-coordinated.sh WEB_SERVICE_JSON LINUX_DESCRIPTOR ANDROID_DESCRIPTOR SIGNING_P12' >&2
  exit 2
}
web=$(realpath -e "$1")
linux=$(realpath -e "$2")
android=$(realpath -e "$3")
signing=$(realpath -e "$4")
export ARKET_ARTIFACTS
ARKET_ARTIFACTS=$(node "$repo/scripts/artifact-root.mjs")
stage=$(mktemp -d "$ARKET_ARTIFACTS/.coordinated.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/source" "$stage/output"
source "$repo/scripts/native-web.sh"
copy_build_source "$repo" "$stage/source"
snapshot="$stage/source"
ln -s "$ARKET_ARTIFACTS/node_modules" "$snapshot/node_modules"

# Freeze the effective routes before builds can run. The web deployment serves
# its descriptor at runtime, so only the installed apps embed a descriptor.
cp -- "$web" "$stage/web.json"
node "$snapshot/scripts/native-bootstrap.mjs" "$linux" "$stage/linux.json"
node "$snapshot/scripts/native-bootstrap.mjs" "$android" "$stage/android.json"
node "$snapshot/scripts/native-bootstrap.mjs" --check-alignment "$stage/web.json" "$stage/linux.json" "$stage/android.json"
unset ARKET_NATIVE_TOR_RELAY
test -x /usr/bin/arti || { echo 'Linux Tor requires /usr/bin/arti.' >&2; exit 1; }
[[ -x "${ARKET_ANDROID_ARTI:-}" ]] || { echo 'Set ARKET_ANDROID_ARTI to the bundled Android Arti executable.' >&2; exit 1; }
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK}" "${NDK_HOME:?Set NDK_HOME to the installed Android NDK}"

(cd "$snapshot" && bash scripts/package.sh)
cp -- "$snapshot"/.local/arket-*.tar.gz{,.sha256} "$stage/output/"
export ARKET_NATIVE_OUTPUT_DIR="$stage/output"
bash "$snapshot/scripts/native-linux.sh" "$stage/linux.json"
bash "$snapshot/scripts/native-android.sh" "$stage/android.json" "$signing"
(cd "$stage/output" && sha256sum --check ./*.tar.gz.sha256)
result="$ARKET_ARTIFACTS/coordinated-${stage##*.}"
mv -T -- "$stage/output" "$result"
printf 'Coordinated Mutinynet builds: %s\n' "$result"
