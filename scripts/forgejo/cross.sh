#!/usr/bin/env bash
# Linux preflight only. The platform WebViews and installers still need native runners.
set -euo pipefail
cd "$(dirname "$0")/../.."
repo=$PWD
python3 -B -c 'import sys; sys.version_info >= (3, 13) or sys.exit("Route verification requires Python 3.13+")'
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:?Set RUNNER_TEMP or TMPDIR}}/cross.XXXXXXXX")
server=
cleanup() {
  if [[ -n $server ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
export TMPDIR="$work" GOTMPDIR="$work"
unset ROUTE_ERROR_FILE

python3 -B native/tests/route/test_server.py
node --test scripts/native-edition.test.mjs scripts/native-routes.test.mjs

# Build the desktop test doubles, and check the simulator stub against the same
# declarations Swift imports. None of these binaries are distributed.
export CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=off
GOOS=windows GOARCH=amd64 go build -o "$work/arti.exe" native/tests/route/sidecar.go
GOOS=darwin GOARCH=arm64 go build -o "$work/arti" native/tests/route/sidecar.go
file -b "$work/arti.exe" | grep -E 'PE32\+ executable.*x86-64'
file -b "$work/arti" | grep -E 'Mach-O 64-bit arm64 executable'
cc -std=c11 -Werror -Wmissing-prototypes -include native/ios/App/arti_mobile.h -fsyntax-only native/tests/route/arti.c

for platform in windows macos ios; do
  echo "Checking $platform fixtures in Chromium with a mocked connection bridge"
  # prepare.py rewrites native source. Never let one platform affect another.
  export RUNNER_TEMP="$work/$platform"
  mkdir "$RUNNER_TEMP"
  git -C "$repo" archive HEAD native/tests/route native/tauri.conf.json native/src/linux.rs native/ios/App/Arket.swift |
    tar -x -C "$RUNNER_TEMP"
  cd "$RUNNER_TEMP"
  python3 -B native/tests/route/prepare.py "$platform"
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -sha256 -config native/tests/route/cert.cnf \
    -keyout route.key -out route.crt 2>openssl.log || { cat openssl.log >&2; exit 1; }
  timeout -k 5s 140s python3 -Bu native/tests/route/server.py "$platform" --webview-only &
  server=$!
  for _ in {1..100}; do
    [[ -f route-ready ]] && break
    kill -0 "$server" 2>/dev/null || break
    sleep 0.1
  done
  [[ -f route-ready ]] || { echo "Route verifier did not start for $platform" >&2; exit 1; }
  timeout -k 5s 130s node "$repo/scripts/forgejo/probe.mjs" "$platform"
  # A successful page alone cannot prove that every request took the right route.
  wait "$server"
  server=
done
