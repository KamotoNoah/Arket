#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
for arg in "$@"; do
  case "$arg" in
    --list|--help|-h) exec node_modules/.bin/playwright test --config web/playwright.config.ts "$@" ;;
  esac
done
source scripts/test-services.sh
if [[ -z ${ARKET_TEST_DATABASE_URL:-} || -z ${ARKET_SERVICE_RELAYS:-} ]]; then
  start_test_services
  # A pinned or proxied dist has no Trade Lab. Local fixtures need all entries
  # from the current source, including shared data and copied public files.
  inputs=(web/src web/public web/*.ts web/*.html package{,-lock}.json native/notice-content.json
    server/internal/market/catalog.json server/internal/httpapi/admin-actions.json
    server/cmd/exitverify scripts/build-exit.sh)
  if [[ ! -s web/dist/index.html || ! -s web/dist/admin.html || ! -s web/dist/trade-lab.html ||
        ! -s web/public/exit-verify.wasm || ! -s web/public/wasm_exec.js ||
        -n "$(find "${inputs[@]}" -newer web/dist/index.html -print -quit)" ]]; then
    (unset ARKET_WEB_RELEASE ARKET_WEB_PROXY_PREVIEW; npm run build)
  fi
fi

# An isolated bundle can borrow the local dispute helper without writing
# into its parent. All workers share one prebuilt boarding fixture.
node scripts/build-admin-case.mjs
if [[ -n ${ARKET_TEST_WEB_ROOT:-} ]]; then
  web_root=$(realpath "$ARKET_TEST_WEB_ROOT")
  if [[ ! -s "$(dirname "$web_root")/admin-case.cjs" ]]; then
    ln -s "$web_root" "$test_work/dist"
    ln -s "$PWD/web/admin-case.cjs" "$test_work/admin-case.cjs"
    export ARKET_TEST_WEB_ROOT="$test_work/dist"
  fi
fi
if [[ -z ${ARKET_BOARDING_FIXTURE:-} ]]; then build_boarding_fixture; fi
node_modules/.bin/playwright test --config web/playwright.config.ts "$@"
if [[ -n $relay_pid ]]; then kill -0 "$relay_pid"; fi
