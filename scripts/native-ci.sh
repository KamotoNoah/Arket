#!/usr/bin/env bash
# Build from a clean checkout. Runners provision the host, verify transfers
# before extraction and keep release credentials out of these build steps.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/native-web.sh

case "$1" in
  assets)
    repo=$PWD
    artifacts=${ARKET_ARTIFACTS:?}
    node scripts/native-descriptors.mjs
    npm ci
    export ARKET_NATIVE_NODE_MODULES="$repo/node_modules"
    # prepare_native_web changes into the per-build staging tree.
    prepare_native_web "$RUNNER_TEMP/service.json" "$RUNNER_TEMP/source"
    node scripts/native-icons.mjs ios native/icons
    python3 -B "$repo/scripts/native-package.py" --assets
    mkdir "$RUNNER_TEMP/assets"
    tar --owner=0 --group=0 --numeric-owner -czf "$RUNNER_TEMP/assets/assets.tgz" \
      .local/native-web native/icons .local/native-build.json
    ;;
  prepare)
    # Read from stdin so Windows drive letters are not parsed as remote hosts.
    tar xzf - < "$RUNNER_TEMP/assets/assets.tgz"
    # Android configures the edition inside its isolated Gradle checkout.
    if [[ $TARGET_PLATFORM != android ]]; then
      node scripts/native-edition.mjs "$TARGET_NETWORK" "$TARGET_PLATFORM"
    fi
    if [[ $TARGET_PLATFORM == windows || $TARGET_PLATFORM == macos ]]; then
      cd native
      npm ci --prefix cli --ignore-scripts --no-audit --no-fund
      cli/node_modules/.bin/tauri icon icons/icon.png -o generated-icons
    fi
    ;;
  arti)
    # Cross builds set the SDK and linker before installing this same sidecar.
    cd native
    shift
    cargo install arti --version '=2.7.0' --locked --no-default-features \
      --features tokio,rustls-ring,static-sqlite,compression,onion-service-client,hsc \
      --root tools --target-dir "$HOME/.cache/arket-ci/arti-target" "$@"
    ;;
  linux)
    build_linux_desktop
    tar --owner=0 --group=0 --numeric-owner -czf arket-linux.tar.gz \
      -C "${CARGO_TARGET_DIR:-native/target}/release" arket-desktop arket-icon.png install-links.sh
    ;;
  android)
    export JAVA_HOME="${JAVA_HOME_21_X64:?}" NDK_HOME="$ANDROID_HOME/ndk/28.2.13676358"
    export ARKET_ANDROID_ARTI="$ARKET_ARTIFACTS/native-android/arti" ARKET_NATIVE_PREBUILT=1
    bash scripts/build-android-arti.sh
    bash scripts/native-android.sh --unsigned .local/native-web/service.json
    mkdir "$RUNNER_TEMP/unsigned"
    mv "$ARKET_ARTIFACTS/native-android/arket-arm64-unsigned.apk" "$RUNNER_TEMP/unsigned/"
    python3 -B scripts/native-package.py --unsigned-android
    ;;
  *) echo "Unknown native build step: $1" >&2; exit 2 ;;
esac
