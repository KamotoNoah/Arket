#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
for arg in "$@"; do
  case "$arg" in
    --list|--help|-h) exec node_modules/.bin/playwright test --config web/playwright.config.ts "$@" ;;
  esac
done
export ARKET_ARTIFACTS
ARKET_ARTIFACTS=$(node scripts/artifact-root.mjs)
artifacts=$ARKET_ARTIFACTS
mkdir -p "$artifacts"/{tmp,go-build-cache,go-mod-cache,npm-cache}
if [[ -z ${TMPDIR:-} ]]; then
  exec bash scripts/with-test-tmp.sh "$artifacts/tmp" "scripts/test-browser.sh" "$@"
fi
export GOTMPDIR="${GOTMPDIR:-$TMPDIR}"
export GOCACHE="${GOCACHE:-$artifacts/go-build-cache}" GOMODCACHE="${GOMODCACHE:-$artifacts/go-mod-cache}"
export npm_config_cache="${npm_config_cache:-$artifacts/npm-cache}"
run_browser() (
  # Keep the dispute helper adjacent to the served bundle. An isolated
  # bundle can borrow the local helper without writing into its parent.
  fixture_dir=$(mktemp -d "$TMPDIR/arket-browser-fixture.XXXXXX")
  trap 'rm -rf "$fixture_dir"' EXIT
  node scripts/build-admin-case.mjs
  if [[ -n "${ARKET_TEST_WEB_ROOT:-}" ]]; then
    web_root=$(realpath "$ARKET_TEST_WEB_ROOT")
    if [[ ! -s "$(dirname "$web_root")/admin-case.cjs" ]]; then
      ln -s "$web_root" "$fixture_dir/dist"
      ln -s "$PWD/web/admin-case.cjs" "$fixture_dir/admin-case.cjs"
      export ARKET_TEST_WEB_ROOT="$fixture_dir/dist"
    fi
  fi
  if [[ -z "${ARKET_BOARDING_FIXTURE:-}" ]]; then
    # Build once outside the timed tests and share the executable with all workers.
    export ARKET_BOARDING_FIXTURE="$fixture_dir/boarding-fixture"
    (cd server && go build -trimpath -o "$ARKET_BOARDING_FIXTURE" ./test/boarding-fixture)
  fi
  node_modules/.bin/playwright test --config web/playwright.config.ts "$@"
)
if [[ -n "${ARKET_TEST_DATABASE_URL:-}" && -n "${ARKET_SERVICE_RELAYS:-}" ]]; then
  run_browser "$@"
  exit
fi
node scripts/prepare-nostr.mjs
node scripts/prepare-strfry.mjs
if [[ ! -s web/dist/index.html || ! -s web/public/exit-verify.wasm || ! -s web/public/wasm_exec.js || -n "$(find web/src -newer web/dist/index.html -print -quit 2>/dev/null)" ]]; then
  npm run build
fi
tmp_root="${TMPDIR:-.local}"
mkdir -p "$tmp_root"
image='postgres:17-alpine@sha256:dc17045ccfd343b49600570ea734b9c4991cf1c3f3302e67df51e3b402dd55c4'
container="arket-go-browser-$$"
relay_pid=""
relay_db="$tmp_root/check-relay-$$"
relay_ready="$tmp_root/check-relay-$$.ready"
relay_log="$tmp_root/check-relay-$$.log"
cleanup() {
  if [[ -n "$relay_pid" ]]; then
    kill "$relay_pid" >/dev/null 2>&1 || true
    wait "$relay_pid" 2>/dev/null || true
  fi
  rm -rf "$relay_db" "$relay_ready" "$relay_log"
  docker rm -f "$container" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker run --detach --rm --name "$container" --publish 127.0.0.1::5432 \
  --tmpfs /var/lib/postgresql/data \
  --env POSTGRES_USER=arket --env POSTGRES_DB=arket_go_check \
  --env POSTGRES_HOST_AUTH_METHOD=trust "$image" >/dev/null
limit=$((SECONDS + 30))
until docker exec "$container" pg_isready -h 127.0.0.1 -U arket -d arket_go_check >/dev/null 2>&1; do
  if (( SECONDS >= limit )); then docker logs "$container"; exit 1; fi
done
docker exec -i "$container" psql -X -U arket -d arket_go_check < server/db/identity.sql >/dev/null
port=$(docker port "$container" 5432/tcp)
export ARKET_TEST_DATABASE_URL="postgres://arket@${port}/arket_go_check?sslmode=disable"
node scripts/relay.mjs --db "$relay_db" --ready-file "$relay_ready" >"$relay_log" 2>&1 &
relay_pid=$!
limit=$((SECONDS + 20))
until [[ -s "$relay_ready" ]]; do
  if (( SECONDS >= limit )); then cat "$relay_log"; exit 1; fi
  sleep 0.1
done
export ARKET_SERVICE_RELAYS=$(cat "$relay_ready")
run_browser "$@"
kill -0 "$relay_pid"
