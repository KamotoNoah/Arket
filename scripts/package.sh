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
# Always build the normal artifact: isolated fallback builds are not releases.
npm run build
mkdir -p .local
staging=$(mktemp -d .local/package.XXXXXX)
trap 'rm -rf "$staging"' EXIT
name="arket-$(node -p 'JSON.parse(require("fs").readFileSync("package.json", "utf8")).version')-$(go env GOOS)-$(go env GOARCH)"
mkdir -p "$staging/$name/bin"
(cd server && go build -trimpath -ldflags=-w -o "../$staging/$name/bin/arket" ./cmd/arket)
cp web/admin-case.cjs "$staging/$name/admin-case.cjs"
cp -R web/dist "$staging/$name/web"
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
mv "$staging/$name.tar.gz" ".local/$name.tar.gz"
(cd .local && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
printf 'Local Mutinynet package: .local/%s.tar.gz\n' "$name"
