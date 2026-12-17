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
  if [[ ! -s web/dist/index.html || ! -s web/public/exit-verify.wasm || ! -s web/public/wasm_exec.js || -n "$(find web/src -newer web/dist/index.html -print -quit 2>/dev/null)" ]]; then
    npm run build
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
