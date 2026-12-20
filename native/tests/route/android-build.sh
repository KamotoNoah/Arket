#!/usr/bin/env bash
# Run from native/ in the disposable route checkout. Gradle signs this debug
# APK with its local test key. The release keystore never enters this job.
set -euo pipefail
cli="$PWD/cli/node_modules/.bin/tauri"
"$cli" android init --ci
ln -sfn "$(realpath "$cli")" tauri

# Exercise the real Android WebView and proxy plugin with the same controlled
# SOCKS listener as desktop. Only the small Arti stand-in is cross-compiled.
GOOS=android GOARCH=amd64 CGO_ENABLED=1 \
  CC="$NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/x86_64-linux-android24-clang" \
  go build -o "$RUNNER_TEMP/arti" tests/route/sidecar.go
ARKET_RELAY_HOST=10.0.2.2 bash ../scripts/native-android-project.sh \
  ../.local/native-web/service.json "$RUNNER_TEMP/route.crt" x86_64 "$RUNNER_TEMP/arti"
"$cli" android build --ci --debug --apk --target x86_64

apk=gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
"$ANDROID_HOME/build-tools/36.0.0/apksigner" verify "$apk"
unzip -tq "$apk" lib/x86_64/libarket_installed.so lib/x86_64/libarti_cli.so
cp "$apk" "$RUNNER_TEMP/route.apk"
