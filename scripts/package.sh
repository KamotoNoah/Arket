#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export ARKET_ARTIFACTS
ARKET_ARTIFACTS=$(node scripts/artifact-root.mjs)
artifacts=$ARKET_ARTIFACTS
mkdir -p "$artifacts"/{tmp,go-build-cache,go-mod-cache,npm-cache}
export TMPDIR="${TMPDIR:-$artifacts/tmp}" GOTMPDIR="${GOTMPDIR:-$artifacts/tmp}"
export GOCACHE="${GOCACHE:-$artifacts/go-build-cache}" GOMODCACHE="${GOMODCACHE:-$artifacts/go-mod-cache}"
export npm_config_cache="${npm_config_cache:-$artifacts/npm-cache}"
# Use the browser pin to select and check the coordinator in this archive.
build_tags=()
suffix=""
if [[ -n ${ARKET_WEB_RELEASE:-} ]]; then
  network=$(node -p 'JSON.parse(process.env.ARKET_WEB_RELEASE).network')
  case "$network" in
    mainnet) build_tags=(-tags arket_mainnet) ;;
    mutinynet) ;;
    *) echo "Unknown release network" >&2; exit 1 ;;
  esac
  suffix="-$network"
fi
npm run build
mkdir -p .local
staging=$(mktemp -d .local/package.XXXXXX)
trap 'rm -rf "$staging"' EXIT
name="arket-$(node -p 'JSON.parse(require("fs").readFileSync("package.json", "utf8")).version')-$(go env GOOS)-$(go env GOARCH)$suffix"
mkdir -p "$staging/$name/bin"
(cd server && go build "${build_tags[@]}" -trimpath -ldflags=-w -o "../$staging/$name/bin/arket" ./cmd/arket)
if [[ -n "$suffix" ]]; then
  expected=$(node -p 'const p=JSON.parse(process.env.ARKET_WEB_RELEASE); p.network+" "+p.coordinator')
  [[ $("$staging/$name/bin/arket" -release-profile) == "$expected" ]] || { echo "Coordinator identity differs from browser release" >&2; exit 1; }
fi
cp web/admin-case.cjs "$staging/$name/admin-case.cjs"
cp -R web/dist "$staging/$name/web"
node scripts/package-go-notices.mjs "$staging/$name/GO-NOTICES.txt" "${build_tags[@]}"
cp LICENSE "$staging/$name/LICENSE"
cp web/src/ui/animals/LICENSE "$staging/$name/ARK-ANIMALS-LICENSE"
cat > "$staging/$name/arket" <<'LAUNCHER'
#!/usr/bin/env bash
set -euo pipefail
bundle=$(cd "$(dirname "$0")" && pwd)
env_args=()
if [[ -f "$bundle/.env" ]]; then env_args=(-env-file "$bundle/.env"); fi
exec "$bundle/bin/arket" "${env_args[@]}" -web "$bundle/web" "$@"
LAUNCHER
chmod +x "$staging/$name/arket"
tar -czf "$staging/$name.tar.gz" -C "$staging" "$name"
(cd "$staging" && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
mv "$staging/$name.tar.gz" ".local/$name.tar.gz"
mv "$staging/$name.tar.gz.sha256" ".local/$name.tar.gz.sha256"
printf 'Coordinator package: .local/%s.tar.gz\n' "$name"
