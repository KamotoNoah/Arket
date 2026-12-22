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
mkdir -p .local
publish=$(mktemp -d "$PWD/.local/verifier.XXXXXX")
trap 'rm -rf -- "$publish"' EXIT
(
  flock 9
  if [[ ! -x "$toolchain/bin/tinygo" ]]; then
    stage=$(mktemp -d "$artifacts/toolchains/.tinygo.XXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    archive="$toolchain.tar.gz"
    if [[ ! -f "$archive" ]]; then
      archive="$stage/$name.tar.gz"
      curl --fail --silent --show-error --location --retry 2 \
        "https://github.com/tinygo-org/tinygo/releases/download/v$version/$name.tar.gz" -o "$archive"
    fi
    if ! printf '%s  %s\n' "$digest" "$archive" | sha256sum --check --status; then
      echo "TinyGo archive checksum mismatch: $archive" >&2
      exit 1
    fi
    tar -xzf "$archive" -C "$stage"
    if [[ $archive != "$toolchain.tar.gz" ]]; then mv -T "$archive" "$toolchain.tar.gz"; fi
    mv "$stage/tinygo" "$toolchain"
  fi
) 9>"$toolchain.lock"

# A clean checkout always builds the verifier. Within one checkout the tests
# and the different web packages can share it if both outputs still match.
exec 8>.local/exit-verifier.lock
flock 8
manifest=.local/exit-verifier.sha256
tinygo="$toolchain/bin/tinygo"
(
  cd server
  "$tinygo" version | tee ../.local/exit-toolchain.txt
  go env GOFLAGS GOEXPERIMENT
  sha256sum go.mod go.sum ../scripts/build-exit.sh "$toolchain/targets/wasm_exec.js"
  # Ask the compiler which local packages it actually uses for the wasm
  # target. Include package data and keep unrelated coordinator edits cheap.
  "$tinygo" list -target=wasm -deps ./cmd/exitverify |
    grep '^arket/server/' | while IFS= read -r package; do
      find "./${package#arket/server/}" -type f ! -name '*_test.go' -print0
    done | LC_ALL=C sort -zu | xargs -0 sha256sum
) | sha256sum > "$publish/inputs"
record() {
  cat "$publish/inputs"
  sha256sum web/public/exit-verify.wasm web/public/wasm_exec.js
}
if [[ -s $manifest && -s web/public/exit-verify.wasm && -s web/public/wasm_exec.js ]] &&
    record | cmp -s - "$manifest"; then
  exit 0
fi

(cd server; "$tinygo" build -target=wasm -no-debug -trimpath -buildvcs=false -o "$publish/exit-verify.wasm" ./cmd/exitverify)
cp "$toolchain/targets/wasm_exec.js" "$publish/wasm_exec.js"
for name in exit-verify.wasm wasm_exec.js; do
  if ! cmp -s "$publish/$name" "web/public/$name"; then
    mv -fT "$publish/$name" "web/public/$name"
  fi
done
record > "$publish/manifest"
mv -fT "$publish/manifest" "$manifest"
