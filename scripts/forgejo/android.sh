#!/usr/bin/env bash
# Only the local test package receives a disposable Android signature.
set -euo pipefail
export JAVA_HOME="${JAVA_HOME_21_X64:?}"
umask 077
key="$RUNNER_TEMP/test-signing.p12"
trap 'rm -f -- "$key"' EXIT
password=$(openssl rand -hex 24)
PASSWORD="$password" "$JAVA_HOME/bin/keytool" -genkeypair -keystore "$key" -storetype PKCS12 -alias arket \
  -storepass:env PASSWORD -keypass:env PASSWORD -keyalg RSA -dname CN=CI
tools="$ANDROID_HOME/build-tools/36.0.0"
"$tools/apksigner" sign --ks "$key" --ks-key-alias arket --ks-pass stdin \
  --out arm64.apk "$RUNNER_TEMP/unsigned/arket-arm64-unsigned.apk" <<< "$password"
"$tools/apksigner" verify arm64.apk
"$tools/zipalign" -c -P 16 4 arm64.apk
