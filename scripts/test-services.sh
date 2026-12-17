#!/usr/bin/env bash
# Shared by check.sh and standalone browser tests. Only the caller that
# starts PostgreSQL and strfry owns their lifetime.
export ARKET_ARTIFACTS
ARKET_ARTIFACTS=$(node scripts/artifact-root.mjs)
mkdir -p "$ARKET_ARTIFACTS"/{tmp,go-build-cache,go-mod-cache,npm-cache}

test_work=$(mktemp -d "${TMPDIR:-$ARKET_ARTIFACTS/tmp}/arket-test.XXXXXXXX")
relay_pid=''
container=''
cleanup_test_services() {
  if [[ -n $relay_pid ]]; then
    kill "$relay_pid" 2>/dev/null || true
    wait "$relay_pid" 2>/dev/null || true
  fi
  if [[ -n $container ]]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  rm -rf -- "$test_work"
}
trap cleanup_test_services EXIT

export TMPDIR="${TMPDIR:-$test_work}"
export GOTMPDIR="${GOTMPDIR:-$TMPDIR}"
export GOCACHE="${GOCACHE:-$ARKET_ARTIFACTS/go-build-cache}" GOMODCACHE="${GOMODCACHE:-$ARKET_ARTIFACTS/go-mod-cache}"
export npm_config_cache="${npm_config_cache:-$ARKET_ARTIFACTS/npm-cache}"

start_test_services() {
  local image='postgres:17-alpine@sha256:dc17045ccfd343b49600570ea734b9c4991cf1c3f3302e67df51e3b402dd55c4'
  local limit port
  node scripts/prepare-nostr.mjs
  node scripts/prepare-strfry.mjs
  container=$(docker run --detach --rm --publish 127.0.0.1::5432 \
    --tmpfs /var/lib/postgresql/data \
    --env POSTGRES_USER=arket --env POSTGRES_DB=arket_go_check \
    --env POSTGRES_HOST_AUTH_METHOD=trust "$image")
  limit=$((SECONDS + 30))
  until docker exec "$container" pg_isready -h 127.0.0.1 -U arket -d arket_go_check >/dev/null 2>&1; do
    if (( SECONDS >= limit )); then docker logs "$container"; return 1; fi
    sleep 0.1
  done
  docker exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U arket -d arket_go_check < server/db/identity.sql >/dev/null
  port=$(docker port "$container" 5432/tcp)
  export ARKET_TEST_DATABASE_URL="postgres://arket@${port}/arket_go_check?sslmode=disable"

  node scripts/relay.mjs --db "$test_work/relay" --ready-file "$test_work/ready" >"$test_work/relay.log" 2>&1 &
  relay_pid=$!
  limit=$((SECONDS + 20))
  until [[ -s $test_work/ready ]]; do
    if ! kill -0 "$relay_pid" 2>/dev/null || (( SECONDS >= limit )); then cat "$test_work/relay.log"; return 1; fi
    sleep 0.1
  done
  export ARKET_SERVICE_RELAYS
  ARKET_SERVICE_RELAYS=$(<"$test_work/ready")
}

build_boarding_fixture() {
  export ARKET_BOARDING_FIXTURE="$test_work/boarding-fixture"
  (cd server && go build -trimpath -o "$ARKET_BOARDING_FIXTURE" ./test/boarding-fixture)
}
