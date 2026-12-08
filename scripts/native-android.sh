#!/usr/bin/env bash
# Build and privately sign the arm64 Android qualification APK.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
export ARKET_ARTIFACTS
ARKET_ARTIFACTS=$(node "$repo/scripts/artifact-root.mjs")
artifacts=$ARKET_ARTIFACTS
case $# in
  1) bootstrap=$(node "$repo/scripts/artifact-root.mjs" --descriptor); signing=$(realpath -e "$1");;
  2) bootstrap=$(realpath -e "$1"); signing=$(realpath -e "$2");;
  *) echo 'Usage: bash scripts/native-android.sh [descriptor.json] /path/to/private-signing.p12' >&2; exit 2;;
esac
relay_ca=${ARKET_RELAY_CA:-}
if [[ -n "$relay_ca" ]]; then relay_ca=$(realpath -e "$relay_ca"); fi
arti=${ARKET_ANDROID_ARTI:-}
if [[ -n "$arti" ]]; then arti=$(realpath -e "$arti"); fi
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK}" "${NDK_HOME:?Set NDK_HOME to the installed Android NDK}"
source_dir="$artifacts/native-android-source"
exec 9>"$artifacts/native-build.lock"
flock -n 9 || { echo 'Another native build is running.' >&2; exit 1; }
source "$repo/scripts/native-web.sh"
prepare_native_web "$bootstrap" "$source_dir"
if [[ -z "$arti" ]] && node -e 'process.exit(require("./.local/native-service.json").torRelays?.length ? 0 : 1)'; then
  echo 'Installed Tor routes require the bundled Arti executable.' >&2; exit 1
fi
export GRADLE_USER_HOME="$artifacts/native-gradle"
cli="$artifacts/native-android-tools/node_modules/.bin/tauri"
if [[ ! -x "$cli" || $("$cli" --version) != 'tauri-cli 2.12.6' ]]; then
  npm install --prefix "$artifacts/native-android-tools" --no-audit --no-fund --save-exact @tauri-apps/cli@2.12.6
fi
cd native
# The pinned CLI owns the generated scaffold. Reuse Gradle caches, not old manifest edits.
if [[ ! -d gen/android ]]; then "$cli" android init --ci; fi
# The npm CLI's generated Gradle task invokes `node tauri` from native/.
ln -sfn "$(realpath "$cli")" tauri
app=gen/android/app
if [[ $(node -p 'require("../.local/native-service.json").network') == mainnet ]]; then
  printf '\nandroid { defaultConfig { applicationId = "org.arket.mainnet" } }\n' >> "$app/build.gradle.kts"
fi
node ../scripts/native-icons.mjs android "$app/src/main/res"
node ../scripts/native-android-manifest.mjs "$app/src/main/AndroidManifest.xml" ../.local/native-service.json "$relay_ca"
# The private relay CA is trusted only for the configured host.
ca_resource="$app/src/main/res/raw/arket_relay_ca.pem"
if [[ -n "$relay_ca" ]]; then
  install -Dm 644 "$relay_ca" "$ca_resource"
else
  rm -f -- "$ca_resource"
fi
install -m 644 android/{MainActivity,ConnectionPlugin,DeviceVault}.kt "$app/src/main/java/org/arket/wallet/"
if ! grep -q 'androidx.webkit:webkit:1.14.0' "$app/build.gradle.kts"; then
  printf '\ndependencies { implementation("androidx.webkit:webkit:1.14.0") }\n' >> "$app/build.gradle.kts"
fi
sidecar="$app/src/main/jniLibs/arm64-v8a/libarti_cli.so"
readelf="$NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-readelf"
android_elf() {
  "$readelf" -h "$1" | grep 'Machine:.*AArch64' >/dev/null || return 1
  "$readelf" -l "$1" | awk '$1=="LOAD" {n++;if ($NF!="0x4000") bad++} END{exit (!n||bad)}'
}
# App-private writable directories cannot execute downloaded programs. Only
# the extracted, signed APK payload may provide the Arti executable.
if [[ -n "$arti" ]]; then
  android_elf "$arti"
  install -Dm 755 "$arti" "$sidecar"
  if ! grep -q 'jniLibs.useLegacyPackaging = true' "$app/build.gradle.kts"; then
    printf '\nandroid { packaging { jniLibs.useLegacyPackaging = true } }\n' >> "$app/build.gradle.kts"
  fi
else
  rm -f -- "$sidecar"
fi
# JNI looks up the plugin by name and dispatches its annotated methods.
printf '%s\n' '-keep class org.arket.wallet.ConnectionPlugin { *; }' '-keep class org.arket.wallet.ProxyEndpoint { *; }' '-keep class org.arket.wallet.DeviceVaultRequest { *; }' > "$app/proguard-arket-connection.pro"
lock_before=$(sha256sum Cargo.lock)
"$cli" android build --ci --apk --target aarch64
verify_coordinated_descriptor "$bootstrap" "$source_dir"
[[ $(sha256sum Cargo.lock) == "$lock_before" ]] || { echo 'Android build changed the pinned Cargo.lock.' >&2; exit 1; }
unsigned=gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk
out="${ARKET_NATIVE_OUTPUT_DIR:-$artifacts/native-android}/arket-arm64.apk"
mkdir -p "$(dirname "$out")"
build_tools="$ANDROID_HOME/build-tools/36.0.0"
stage=$(mktemp -d "$(dirname "$out")/.signing.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
"$build_tools/zipalign" -P 16 -f 4 "$unsigned" "$stage/aligned.apk"
# apksigner prompts for the existing private keystore password on stdin.
"$build_tools/apksigner" sign --ks "$signing" --ks-key-alias arket --out "$stage/signed.apk" "$stage/aligned.apk"
"$build_tools/apksigner" verify "$stage/signed.apk"
"$build_tools/zipalign" -c -P 16 4 "$stage/signed.apk"
expected=lib/arm64-v8a/libarket_installed.so
if [[ -n "$arti" ]]; then expected+=$'\n'lib/arm64-v8a/libarti_cli.so; fi
libraries=$(unzip -Z1 "$stage/signed.apk" | grep '^lib/.*\.so$' | LC_ALL=C sort)
[[ "$libraries" == "$expected" ]] || { echo 'Unexpected native APK contents.' >&2; exit 1; }
while IFS= read -r entry; do
  unzip -p "$stage/signed.apk" "$entry" > "$stage/library.so"
  android_elf "$stage/library.so" || { echo "Wrong architecture or ELF alignment: $entry" >&2; exit 1; }
done <<< "$libraries"
mv -f -- "$stage/signed.apk" "$out"
printf 'Android build: %s\n' "$out"
