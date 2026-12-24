#!/usr/bin/env bash
# Exercise the shared Swift code on Linux. Full iOS type checking needs the Apple SDK.
set -euo pipefail
cd "$(dirname "$0")/../../native/ios"
# The inbox executable runs on Linux even when the caller is cross-compiling.
unset SDKROOT IPHONEOS_DEPLOYMENT_TARGET
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:?Set RUNNER_TEMP or TMPDIR}}/swift.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
export TMPDIR="$work" XDG_CACHE_HOME="$work/cache"

swiftc -swift-version 5 -module-cache-path "$work/modules" \
  Shared/PaymentInput.swift App/TradeActivation.swift Tests/PaymentInboxTests.swift -o "$work/test-inbox"
"$work/test-inbox"
echo "Swift payment inbox and trade link tests passed on the host"

# The relay bridge only needs Foundation, so check its C imports and reply
# callback types on the host even when the iPhone SDK isn't installed.
swiftc -swift-version 5 -module-cache-path "$work/modules" -typecheck \
  -import-objc-header App/arti_mobile.h App/OnionRelay.swift

# Mirror the two source groups from project.yml, including shared files in each.
shopt -s globstar
for target in App Share; do
  swiftc -frontend -parse -target arm64-apple-ios17.0 -swift-version 5 \
    "$target"/**/*.swift Shared/**/*.swift
  echo "iOS 17 $target Swift syntax passed (parse only)"
done
