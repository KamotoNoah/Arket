#!/usr/bin/env bash
# Build the arm64 Android qualification APK. CI signs releases on a separate runner.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
export ARKET_ARTIFACTS
ARKET_ARTIFACTS=$(node "$repo/scripts/artifact-root.mjs")
artifacts=$ARKET_ARTIFACTS
if [[ ${1:-} == --unsigned && $# == 2 ]]; then
  bootstrap=$(realpath -e "$2")
  signing=''
else
  case $# in
    1) bootstrap=$(node "$repo/scripts/artifact-root.mjs" --descriptor); signing=$(realpath -e "$1");;
    2) bootstrap=$(realpath -e "$1"); signing=$(realpath -e "$2");;
    *) echo 'Usage: bash scripts/native-android.sh [descriptor.json] /path/to/private-signing.p12 | --unsigned descriptor.json' >&2; exit 2;;
  esac
fi
relay_ca=${ARKET_RELAY_CA:-}
if [[ -n "$relay_ca" ]]; then relay_ca=$(realpath -e "$relay_ca"); fi
arti=${ARKET_ANDROID_ARTI:-}
if [[ -n "$arti" ]]; then arti=$(realpath -e "$arti"); fi
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK}" "${NDK_HOME:?Set NDK_HOME to the installed Android NDK}"
source_dir="$artifacts/native-android-source"
exec 9>"$artifacts/native-build.lock"
flock -n 9 || { echo 'Another native build is running.' >&2; exit 1; }
source "$repo/scripts/native-web.sh"
if [[ -n "$arti" ]] && ! verify_native_paths "$arti" "$artifacts/android-arti-source"; then
  echo 'Rebuild ARKET_ANDROID_ARTI with bash scripts/build-android-arti.sh.' >&2
  exit 1
fi
prepare_native_web "$bootstrap" "$source_dir"
network=$(node -p 'require("./.local/native-service.json").network')
node scripts/native-edition.mjs "$network" android
if [[ -z "$arti" ]] && node -e 'process.exit(require("./.local/native-service.json").torRelays?.length ? 0 : 1)'; then
  echo 'Installed Tor routes require the bundled Arti executable.' >&2; exit 1
fi
export GRADLE_USER_HOME="$artifacts/native-gradle"
tool_dir="$artifacts/native-android-tools"
cli="$tool_dir/node_modules/.bin/tauri"
if [[ ! -x "$cli" ]] || ! cmp -s "$repo/native/cli/package-lock.json" "$tool_dir/package-lock.json"; then
  mkdir -p "$tool_dir"
  cp -- "$repo"/native/cli/package{,-lock}.json "$tool_dir/"
  npm ci --prefix "$tool_dir" --ignore-scripts --no-audit --no-fund
fi
expected_cli=$(node -p 'require(process.argv[1]).dependencies["@tauri-apps/cli"]' "$repo/native/cli/package.json")
[[ $("$cli" --version) == "tauri-cli $expected_cli" ]] || { echo 'Unexpected native CLI version.' >&2; exit 1; }
# Cargo combines target cfg flags with the NDK linker arguments set by Tauri.
# Keep this file in the generated checkout, outside the operator's Cargo home.
mkdir -p .cargo
printf "[target.'cfg(target_os = \"android\")']\nrustflags = %s\n" "$(native_path_flags)" > .cargo/config.toml
cd native
# Recreate the project from the pinned CLI and keep Gradle's external cache.
"$cli" android init --ci
# The npm CLI's generated Gradle task invokes `node tauri` from native/.
ln -sfn "$(realpath "$cli")" tauri
app=gen/android/app
# Set both labels so the launcher and the share sheet identify the same
# edition. Keep the Kotlin namespace stable across package IDs.
app_id=org.arket.wallet
app_label=Arket
if [[ $network == mainnet ]]; then
  app_id=org.arket.mainnet
  app_label="Arket Mainnet"
fi
sed -i -E "s/(applicationId = \")org\\.arket\\.(wallet|mainnet)\"/\\1$app_id\"/g" "$app/build.gradle.kts"
sed -i -E "s@(<string name=\"(app_name|main_activity_title)\">)[^<]*@\\1\"$app_label\"@" "$app/src/main/res/values/strings.xml"
node ../scripts/native-icons.mjs android "$app/src/main/res"
node ../scripts/native-android-manifest.mjs "$app/src/main/AndroidManifest.xml" ../.local/native-service.json "$relay_ca"
# The private relay CA is trusted only for the configured host.
ca_resource="$app/src/main/res/raw/arket_relay_ca.pem"
if [[ -n "$relay_ca" ]]; then
  install -Dm 644 "$relay_ca" "$ca_resource"
else
  rm -f -- "$ca_resource"
fi
install -m 644 android/*.kt "$app/src/main/java/org/arket/wallet/"
# WebView's asynchronous startup API is stable from AndroidX WebKit 1.16.
sed -i 's/androidx\.webkit:webkit:1\.14\.0"/androidx.webkit:webkit:1.16.0"/g' "$app/build.gradle.kts"
if ! grep -Fq 'androidx.webkit:webkit:1.16.0"' "$app/build.gradle.kts"; then
  printf '\ndependencies { implementation("androidx.webkit:webkit:1.16.0") }\n' >> "$app/build.gradle.kts"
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
build_native_release "$cli" android build --ci --apk --target aarch64
verify_coordinated_descriptor "$bootstrap" "$source_dir"
[[ $(sha256sum Cargo.lock) == "$lock_before" ]] || { echo 'Android build changed the pinned Cargo.lock.' >&2; exit 1; }
unsigned=gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk
out="${ARKET_NATIVE_OUTPUT_DIR:-$artifacts/native-android}/arket-arm64.apk"
if [[ -z "$signing" ]]; then out="${out%.apk}-unsigned.apk"; fi
mkdir -p "$(dirname "$out")"
build_tools="$ANDROID_HOME/build-tools/36.0.0"
stage=$(mktemp -d "$(dirname "$out")/.signing.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
"$build_tools/aapt" dump badging "$unsigned" >"$stage/badging"
grep -Fq "package: name='$app_id'" "$stage/badging"
grep -Fq "application-label:'$app_label'" "$stage/badging"
apk="$stage/aligned.apk"
"$build_tools/zipalign" -P 16 -f 4 "$unsigned" "$apk"
if [[ -n "$signing" ]]; then
  # apksigner prompts for the existing private keystore password on stdin.
  "$build_tools/apksigner" sign --ks "$signing" --ks-key-alias arket --out "$stage/signed.apk" "$apk"
  apk="$stage/signed.apk"
  "$build_tools/apksigner" verify "$apk"
fi
"$build_tools/zipalign" -c -P 16 4 "$apk"
expected=lib/arm64-v8a/libarket_installed.so
if [[ -n "$arti" ]]; then expected+=$'\n'lib/arm64-v8a/libarti_cli.so; fi
libraries=$(unzip -Z1 "$apk" | grep '^lib/.*\.so$' | LC_ALL=C sort)
[[ "$libraries" == "$expected" ]] || { echo 'Unexpected native APK contents.' >&2; exit 1; }
while IFS= read -r entry; do
  unzip -p "$apk" "$entry" > "$stage/library.so"
  verify_native_paths "$stage/library.so" "$source_dir"
  android_elf "$stage/library.so" || { echo "Wrong architecture or ELF alignment: $entry" >&2; exit 1; }
done <<< "$libraries"
mv -f -- "$apk" "$out"
printf 'Android build: %s\n' "$out"
