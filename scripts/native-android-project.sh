#!/usr/bin/env bash
# Configure the generated Tauri app from native/ for both packaging and route tests.
set -euo pipefail
app=gen/android/app
descriptor=$1
relay_ca=$2
abi=$3
arti=$4
# Tauri enables Gradle's configuration cache. Each build starts from a fresh
# project, and serializing lintVital's classpath can fail before lint runs.
properties=gen/android/gradle.properties
touch "$properties"
awk '!/^[[:space:]]*org\.gradle\.configuration-cache([[:space:]:=]|$)/' "$properties" > "$properties.tmp"
echo 'org.gradle.configuration-cache=false' >> "$properties.tmp"
mv "$properties.tmp" "$properties"

install -m 644 android/buildSrc.settings.gradle.kts gen/android/buildSrc/settings.gradle.kts

node ../scripts/native-icons.mjs android "$app/src/main/res"
node ../scripts/native-android-manifest.mjs "$app/src/main/AndroidManifest.xml" "$descriptor" "$relay_ca"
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
sidecar="$app/src/main/jniLibs/$abi/libarti_cli.so"
if [[ -n "$arti" ]]; then
  install -Dm 755 "$arti" "$sidecar"
  if ! grep -q 'jniLibs.useLegacyPackaging = true' "$app/build.gradle.kts"; then
    printf '\nandroid { packaging { jniLibs.useLegacyPackaging = true } }\n' >> "$app/build.gradle.kts"
  fi
else
  rm -f -- "$sidecar"
fi
# JNI looks up the plugin by name and dispatches its annotated methods.
printf '%s\n' '-keep class org.arket.wallet.ConnectionPlugin { *; }' '-keep class org.arket.wallet.ProxyEndpoint { *; }' '-keep class org.arket.wallet.DeviceVaultRequest { *; }' > "$app/proguard-arket-connection.pro"
