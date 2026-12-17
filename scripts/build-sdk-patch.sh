#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Upstream commit a8089e1 (sdk 0.5.22 / swap 0.1.24).
# Apply the current wallet and swap contracts, storage schemas and recovery rules.
work="$PWD/.local/sdk-patch-build"
archive="$work/upstream.tgz"
mkdir -p "$work" patches
curl --fail --location --silent --show-error 'https://api.github.com/repos/arkade-os/ts-sdk/tarball/a8089e1e86573e51e3a9bfbadc1ee46a9bee1cd5' -o "$archive"
printf '%s  %s\n' '2d0f22d5985cdb5e3227a36f9597af4a41bde4a38bca0fd4dae921d70b3b4be0' "$archive" | sha256sum --check
rm -rf "$work/source"
mkdir -p "$work/source"
tar -xzf "$archive" --strip-components=1 -C "$work/source"
patch --batch --forward --fuzz=0 --directory="$work/source" -p1 < patches/sdk-durable-attempts.patch
# tsup's optional Rollup pass races shared-chunk import order. Esbuild already
# bundles these entries; omit that second pass for reproducible local artifacts.
# The application's Vite build still removes unused code from the shipped worker.
node --input-type=module - "$work/source" <<'JS'
import {readFile,writeFile} from 'node:fs/promises';
const path=process.argv[2]+'/packages/sdk/tsup.config.ts';
const config=await readFile(path,'utf8');
if(!config.includes('treeshake: true,'))throw new Error('Pinned SDK build configuration changed.');
await writeFile(path,config.replace('treeshake: true,','treeshake: false,'));
JS
npx --yes pnpm@10.25.0 --dir "$work/source" install --frozen-lockfile --ignore-scripts
# Rollup's declaration graph assigns shared export aliases in file-load order.
# One I/O worker keeps those aliases stable across fresh source directories.
NODE_OPTIONS=--max-old-space-size=6144 UV_THREADPOOL_SIZE=1 GOMAXPROCS=1 npx --yes pnpm@10.25.0 --dir "$work/source" --filter @arkade-os/sdk build
NODE_OPTIONS=--max-old-space-size=6144 UV_THREADPOOL_SIZE=1 GOMAXPROCS=1 npx --yes pnpm@10.25.0 --dir "$work/source" --filter @arkade-os/swap build
node scripts/pack-sdk-patch.mjs "$work/source" --verify
