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
link_flags="-w"
suffix=""
if [[ -n ${ARKET_WEB_RELEASE:-} || -n ${ARKET_WEB_PROXY_PREVIEW:-} ]]; then
  # The browser keeps its relay settings. Only its validated public identity
  # goes to the coordinator, which otherwise matches JSON keys case-insensitively.
  profile=$(node --input-type=module -e '
    import {parseWebProxyPreview,parseWebRelease} from "./web/src/release.ts";
    const {ARKET_WEB_RELEASE:fixed,ARKET_WEB_PROXY_PREVIEW:preview}=process.env;
    if(fixed && preview) throw new Error("Choose either a fixed browser release or a proxied preview.");
    const {network,coordinator,service,treasuryDescriptor,origin,onionOrigin}=fixed?parseWebRelease(fixed):parseWebProxyPreview(preview);
    const identity={network,coordinator,service,treasuryDescriptor,origin,onionOrigin,proxyPreview:!fixed};
    console.log(network,coordinator,Buffer.from(JSON.stringify(identity)).toString("base64"));
  ')
  read -r network coordinator pin <<<"$profile"
  if [[ $network == mainnet ]]; then build_tags=(-tags arket_mainnet); fi
  link_flags+=" -X main.packagedDescriptor=$pin"
  suffix="-$network"
  if [[ -n ${ARKET_WEB_PROXY_PREVIEW:-} ]]; then suffix+="-preview"; fi
fi
mkdir -p .local
staging=$(mktemp -d .local/package.XXXXXX)
trap 'rm -rf "$staging"' EXIT
name="arket-$(node -p 'JSON.parse(require("fs").readFileSync("package.json", "utf8")).version')-$(go env GOOS)-$(go env GOARCH)$suffix"
mkdir -p "$staging/$name/bin"
if [[ -n "$suffix" ]]; then
  # Never replace the local preview or another network's assets while packaging.
  npm run build -- --outDir "$PWD/$staging/$name/web"
else
  npm run build
  cp -R web/dist "$staging/$name/web"
fi
(cd server && go build "${build_tags[@]}" -trimpath -ldflags="$link_flags" -o "../$staging/$name/bin/arket" ./cmd/arket)
if [[ -n "$suffix" ]]; then
  [[ $("$staging/$name/bin/arket" -release-profile) == "$network $coordinator" ]] || { echo "Coordinator identity differs from browser release" >&2; exit 1; }
fi
cp web/admin-case.cjs "$staging/$name/admin-case.cjs"
cp market.example.jsonc "$staging/$name/"
mkdir -p "$staging/$name/docs"
cp docs/market-prices.md "$staging/$name/docs/"
node scripts/package-js-notices.mjs "$staging/$name/JS-NOTICES.txt"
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
tar --owner=0 --group=0 --numeric-owner -czf "$staging/$name.tar.gz" -C "$staging" "$name"
(cd "$staging" && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
mv "$staging/$name.tar.gz" ".local/$name.tar.gz"
mv "$staging/$name.tar.gz.sha256" ".local/$name.tar.gz.sha256"
printf 'Coordinator package: .local/%s.tar.gz\n' "$name"
