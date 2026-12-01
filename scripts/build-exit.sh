#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export ARKET_ARTIFACTS
ARKET_ARTIFACTS=$(node "$(dirname "$0")/artifact-root.mjs")
artifacts=$ARKET_ARTIFACTS
export TMPDIR="${TMPDIR:-$artifacts/tmp}" GOTMPDIR="${GOTMPDIR:-$artifacts/tmp}"
export GOCACHE="${GOCACHE:-$artifacts/go-build-cache}" GOMODCACHE="${GOMODCACHE:-$artifacts/go-mod-cache}"
export XDG_CACHE_HOME="$artifacts/compiler-cache"
mkdir -p "$TMPDIR" "$GOTMPDIR" "$XDG_CACHE_HOME" "$artifacts/toolchains" web/public

version=0.44.0
arch=$(go env GOHOSTARCH)
case "$(go env GOHOSTOS)/$arch" in
  linux/amd64) digest=ed0f45543a49ff2a99120a5a1b8814a0750e1fda1a66f8e2a0a172576134aaf9 ;;
  linux/arm64) digest=48cece9e1e886a176caad0918182d90f8348ad3084774e6239f42e5e11e40990 ;;
  *) echo 'The pinned verifier build requires Linux amd64 or arm64.' >&2; exit 1 ;;
esac
name="tinygo$version.linux-$arch"
toolchain="$artifacts/toolchains/$name"
stage=$(mktemp -d "$TMPDIR/arket-verifier.XXXXXX")
trap 'rm -rf "$stage"' EXIT
(
  flock 9
  if [[ ! -x "$toolchain/bin/tinygo" ]]; then
    curl --fail --silent --show-error --location --retry 2 \
      "https://github.com/tinygo-org/tinygo/releases/download/v$version/$name.tar.gz" -o "$stage/toolchain.tar.gz"
    printf '%s  %s\n' "$digest" "$stage/toolchain.tar.gz" | sha256sum --check --status
    tar -xzf "$stage/toolchain.tar.gz" -C "$stage"
    mv "$stage/tinygo" "$toolchain"
  fi
) 9>"$toolchain.lock"

node scripts/prepare-nostr.mjs
(cd server; "$toolchain/bin/tinygo" build -target=wasm -no-debug -o "$stage/exit-verify.wasm" ./cmd/exitverify)
cp "$toolchain/targets/wasm_exec.js" "$stage/wasm_exec.js"
for name in exit-verify.wasm wasm_exec.js; do
  cp "$stage/$name" "web/public/$name"
done
