#!/usr/bin/env bash
# The shared coordinator always needs the wallet, dashboard and Trade Lab,
# even when isolated tests use their own bundle. Pinned builds omit the lab.
set -euo pipefail
cd "$(dirname "$0")/.."

require_preview() {
  local root=$1 file
  shift
  for file in "$root"/{index.html,admin.html,trade-lab.html,exit-verify.wasm,wasm_exec.js} "$@"; do
    if [[ ! -f $file || ! -s $file ]]; then
      echo "Missing or empty browser preview file: $file" >&2
      return 1
    fi
  done
}

if [[ -v ARKET_CI_PREVIEW ]]; then
  # A signed download is the only source for this run. Checkout timestamps
  # say nothing about its freshness, and a rebuild would replace signed files.
  dir=${ARKET_CI_PREVIEW:?Expected the signed preview directory}
  python3 .github/actions/signed-artifact/signatures.py verify-ci "$dir"
  if [[ $(git rev-parse HEAD) != "${GITHUB_SHA:?}" || $(<"$dir/COMMIT") != "$GITHUB_SHA" ]]; then
    echo "Checkout or preview does not match $GITHUB_SHA" >&2
    exit 1
  fi
  name="arket-$(node -p 'require("./package.json").version')-$(go env GOOS)-$(go env GOARCH)"
  if ! (cd "$dir" && sha256sum "$name.tar.gz" | cmp -s - "$name.tar.gz.sha256"); then
    echo "Preview checksum mismatch: $name.tar.gz" >&2
    exit 1
  fi

  mkdir -p .local
  stage=$(mktemp -d .local/preview.XXXXXX)
  trap 'rm -rf -- "$stage"' EXIT
  tar -xzf "$dir/$name.tar.gz" -C "$stage" "$name/web" "$name/admin-case.cjs"
  require_preview "$stage/$name/web" "$stage/$name/admin-case.cjs"
  mv -T "$stage/$name/web" web/dist
  mv -T "$stage/$name/admin-case.cjs" web/admin-case.cjs
  cp -p web/dist/{exit-verify.wasm,wasm_exec.js} web/public/
  cp "$dir/$name.tar.gz"{,.sha256} .local/
else
  inputs=(web/src web/public web/{vite.config,compress,help-markdown,module-workers}.ts web/*.html
    package{,-lock}.json native/notice-content.json server/internal/market/catalog.json
    server/internal/httpapi/admin-actions.json server/{cmd/exitverify,internal/bitcoin,internal/deployment}
    server/go.{mod,sum} scripts/build-exit.sh)
  verifier=(web/public/{exit-verify.wasm,wasm_exec.js})
  if require_preview web/dist "${verifier[@]}" 2>/dev/null &&
      newer=$(find "${inputs[@]}" -newer web/dist/index.html -print -quit) && [[ -z $newer ]]; then
    node scripts/build-admin-case.mjs
  else
    unset ARKET_WEB_RELEASE ARKET_WEB_PROXY_PREVIEW
    npm run build
  fi
  require_preview web/dist "${verifier[@]}" web/admin-case.cjs
fi
