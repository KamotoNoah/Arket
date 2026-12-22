#!/usr/bin/env bash
set -euo pipefail
# npm pack records file permissions, including the build user's umask.
umask 077
cd "$(dirname "$0")/.."
# Upstream commit 5547361 (sdk 0.5.24 / swap 0.1.26).
# Apply the current wallet and swap contracts, storage schemas and recovery rules.
work="$PWD/.local/sdk-patch-build"
archive="$work/upstream.tgz"
mkdir -p "$work" patches
curl --fail --location --silent --show-error 'https://api.github.com/repos/arkade-os/ts-sdk/tarball/55473617c709a4b4260a8cac67a609ba359e361e' -o "$archive"
printf '%s  %s\n' '522f6009d87831cf5ccc1654d721f161b8391a0c6efc78c8bfbdbd26065d8fc3' "$archive" | sha256sum --check
rm -rf "$work/source"
mkdir -p "$work/source"
tar -xzf "$archive" --strip-components=1 -C "$work/source"
patch --batch --forward --fuzz=0 --directory="$work/source" -p1 < patches/sdk-durable-attempts.patch
npx --yes pnpm@10.25.0 --dir "$work/source" --filter @arkade-os/sdk --filter @arkade-os/swap install --frozen-lockfile --ignore-scripts
# Rollup's declaration graph assigns shared export aliases in file-load order.
# One I/O worker keeps those aliases stable across fresh source directories.
NODE_OPTIONS=--max-old-space-size=6144 UV_THREADPOOL_SIZE=1 GOMAXPROCS=1 npx --yes pnpm@10.25.0 --dir "$work/source" --filter @arkade-os/sdk build
NODE_OPTIONS=--max-old-space-size=6144 UV_THREADPOOL_SIZE=1 GOMAXPROCS=1 npx --yes pnpm@10.25.0 --dir "$work/source" --filter @arkade-os/swap build
node scripts/pack-sdk-patch.mjs "$work/source" --verify
