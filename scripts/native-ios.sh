#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../native/ios"
version=$(node -p "require('../../package.json').version")
command -v xcodegen >/dev/null || brew install xcodegen
rustup target add aarch64-apple-ios
cargo build --manifest-path tor-native/Cargo.toml --locked --release --target aarch64-apple-ios --target-dir tor-native/target
mkdir -p WebApp build
stage=$(mktemp -d "$PWD/build/package.XXXXXX")
trap 'rm -rf "$stage"' EXIT
swiftc -swift-version 5 Shared/PaymentInput.swift Tests/PaymentInboxTests.swift -o "$stage/test-inbox"
"$stage/test-inbox"
mkdir "$stage/Payload"
cp ../icons/AppIcon.png App/Assets.xcassets/AppIcon.appiconset/AppIcon.png
rsync -a --delete ../../.local/native-web/ WebApp/
node -p "require('../tauri.conf.json').app.security.csp" >WebApp/native-csp.txt
xcodegen generate
xcodebuild -project Arket.xcodeproj -scheme Arket -configuration Release -sdk iphoneos -destination 'generic/platform=iOS' -derivedDataPath build/xcode CODE_SIGNING_ALLOWED=NO MARKETING_VERSION="$version" CURRENT_PROJECT_VERSION="${GITHUB_RUN_NUMBER:-1}" build
app="$stage/Payload/Arket.app"
ditto build/xcode/Build/Products/Release-iphoneos/Arket.app "$app"
ipa="$stage/Arket-unsigned.ipa"
(cd "$stage" && ditto -c -k --keepParent Payload "$ipa")
unzip -q "$ipa" -d "$stage/check"
packed="$stage/check/Payload/Arket.app"
diff -qr WebApp "$packed/WebApp"
lipo -verify_arch arm64 "$packed/Arket"
lipo -verify_arch arm64 "$packed/PlugIns/ArketShare.appex/ArketShare"
cmp ../notice-content.json "$packed/notice-content.json"
test -n "$(plutil -extract NSFaceIDUsageDescription raw "$packed/Info.plist")"
test "$(plutil -extract NSExtension.NSExtensionPointIdentifier raw "$packed/PlugIns/ArketShare.appex/Info.plist")" = com.apple.share-services
test ! -e "$packed/embedded.mobileprovision"
test ! -d "$packed/_CodeSignature"
mv "$ipa" build/Arket-unsigned.ipa
