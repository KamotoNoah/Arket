#!/usr/bin/env bash
set -euo pipefail
# npm pack records file permissions, including the build user's umask.
umask 077
cd "$(dirname "$0")/.."
# Upstream commit db877ca (sdk 0.5.25 / swap 0.1.27).
# Apply the current wallet and swap contracts, storage schemas and recovery rules.
work="$PWD/.local/sdk-patch-build"
archive="$work/upstream.tgz"
mkdir -p "$work" patches
curl --fail --location --silent --show-error 'https://api.github.com/repos/arkade-os/ts-sdk/tarball/db877ca5be41890b374e47852da17ea36d8e68db' -o "$archive"
printf '%s  %s\n' 'dc18579fb94af2e3da87d321b0dd6c50ffb4c78eae2bff6f541d0e119ecd46d3' "$archive" | sha256sum --check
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
