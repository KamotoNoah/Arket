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
swiftc -swift-version 5 Shared/PaymentInput.swift App/TradeActivation.swift Tests/PaymentInboxTests.swift -o "$stage/test-inbox"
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
case "$(node -p 'require("./WebApp/service.json").network')" in
  mainnet) id=org.arket.mainnet; label="Arket Mainnet" ;;
  mutinynet) id=org.arket.wallet; label=Arket ;;
  *) echo "Unknown package network." >&2; exit 1 ;;
esac
share="$packed/PlugIns/ArketShare.appex"
test "$(plutil -extract CFBundleIdentifier raw "$packed/Info.plist")" = "$id"
test "$(plutil -extract CFBundleIdentifier raw "$share/Info.plist")" = "$id.share"
for plist in "$packed/Info.plist" "$share/Info.plist"; do
  test "$(plutil -extract CFBundleDisplayName raw "$plist")" = "$label"
done
python3 ../../scripts/native_apple.py ios "$packed"
cmp ../notice-content.json "$packed/notice-content.json"
test -n "$(plutil -extract NSFaceIDUsageDescription raw "$packed/Info.plist")"
test "$(plutil -extract NSExtension.NSExtensionPointIdentifier raw "$share/Info.plist")" = com.apple.share-services
for bundle in "$packed" "$share"; do
  test ! -e "$bundle/embedded.mobileprovision"
  test ! -e "$bundle/_CodeSignature"
done
mv "$ipa" build/Arket-unsigned.ipa
