#!/usr/bin/env bash
# Opt-in cross-builds on an authorized Linux worker. SDKs stay outside the checkout.
set -euo pipefail
cd "$(dirname "$0")/../.."
sdk=${ARKET_APPLE_SDK_DIR:?Set ARKET_APPLE_SDK_DIR to the prepared SDK directory}
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/arket-ci/apple}"
out=${RUNNER_TEMP:?}/apple
mkdir -p "$out"

# The Swift worker can be separate from the Linux linker. Bind both objects to
# the exact source set and compiler invocation before crossing workers.
swift_manifest() {
    printf '# swift %s sdk %s\n' "$swift_version" "$version"
    sha256sum scripts/forgejo/{apple,swift}.sh native/ios/{App,Shared,Share,Tests}/*.swift native/ios/App/*.h
    (cd "$out" && sha256sum Arket.o ArketShare.o)
}

case "$1" in
  macos)
    export SDKROOT="$sdk/MacOSX.sdk" MACOSX_DEPLOYMENT_TARGET=14.0
    export CC_aarch64_apple_darwin=clang AR_aarch64_apple_darwin=llvm-ar
    export CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER="$out/mac-link"
    cat > "$out/mac-link" <<'LINK'
#!/bin/bash
exec clang -target arm64-apple-macos14.0 -isysroot "$SDKROOT" -fuse-ld=lld "$@" "$ARKET_APPLE_SDK_DIR/libclang_rt.osx.a"
LINK
    chmod +x "$out/mac-link"
    target=aarch64-apple-darwin
    bash scripts/native-ci.sh arti --target "$target"
    cargo build --locked --release --manifest-path native/Cargo.toml --target "$target" --bin arket-desktop
    python3 -B scripts/forgejo/apple_package.py macos "$CARGO_TARGET_DIR/$target/release/arket-desktop" \
      native/tools/bin/arti macos-arm64-test.zip
    ;;
  ios|ios-compile)
    export SDKROOT="$sdk/iPhoneOS.sdk" IPHONEOS_DEPLOYMENT_TARGET=17.0
    export CC_aarch64_apple_ios=clang AR_aarch64_apple_ios=llvm-ar
    version=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["Version"])' "$SDKROOT/SDKSettings.json")
    if [[ $1 == ios && -n ${ARKET_IOS_OBJECTS:-} ]]; then
      cp "$ARKET_IOS_OBJECTS"/{Arket.o,ArketShare.o,swift.sha256} "$out/"
      swift_version=$(sed -nE '1s/^# swift ([0-9]+(\.[0-9]+)+) sdk .*/\1/p' "$out/swift.sha256")
      : "${swift_version:?Missing Swift compiler version in object manifest}"
    else
      bash scripts/forgejo/swift.sh
      swift_version=$(swiftc --version | sed -nE 's/^.*Swift version ([0-9]+(\.[0-9]+)+).*/\1/p')
      : "${swift_version:?Could not identify Swift compiler}"
      # Swift records absolute module paths, including the spelling of symlinks.
      flags=(-sdk "$SDKROOT" -target arm64-apple-ios17.0 -swift-version 5 -module-cache-path "$(realpath -m "$out/modules")"
        -resource-dir "${ARKET_SWIFT_RESOURCES:?Set ARKET_SWIFT_RESOURCES to the Swift Darwin resource directory}"
        -Xfrontend -enable-cross-import-overlays -parse-as-library -whole-module-optimization -emit-object)
      (
        cd native/ios
        swiftc "${flags[@]}" -module-name Arket -import-objc-header App/arti_mobile.h \
          App/*.swift Shared/*.swift -o "$out/Arket.o"
        swiftc "${flags[@]}" -module-name ArketShare -application-extension \
          Share/*.swift Shared/*.swift -o "$out/ArketShare.o"
      )
      swift_manifest > "$out/swift.sha256"
      [[ $1 == ios ]] || exit 0
    fi
    swift_manifest | diff -u "$out/swift.sha256" -
    export CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
    cargo build --locked --release --manifest-path native/ios/tor-native/Cargo.toml --target aarch64-apple-ios --lib
    link=(-arch arm64 -platform_version ios "$IPHONEOS_DEPLOYMENT_TARGET" "$version" -syslibroot "$SDKROOT"
      -L "$SDKROOT/usr/lib/swift" -rpath /usr/lib/swift -dead_strip -no_adhoc_codesign)
    ld64.lld "${link[@]}" -o "$out/Arket" "$out/Arket.o" \
      "$CARGO_TARGET_DIR/aarch64-apple-ios/release/libarti_mobile.a" "$sdk/libclang_rt.ios.a" \
      -framework Security -framework Network -framework SystemConfiguration -lz -lresolv -lSystem -lobjc
    ld64.lld "${link[@]}" -o "$out/ArketShare" "$out/ArketShare.o" -application_extension \
      -e _NSExtensionMain -framework Foundation -framework UIKit -lSystem -lobjc "$sdk/libclang_rt.ios.a"
    python3 -B scripts/forgejo/apple_package.py ios "$out/Arket" "$out/ArketShare" unsigned.ipa
    ;;
  *) echo 'Expected macos, ios or ios-compile' >&2; exit 2 ;;
esac
