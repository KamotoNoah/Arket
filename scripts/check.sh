#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export ARKET_ARTIFACTS
ARKET_ARTIFACTS=$(node scripts/artifact-root.mjs)
artifacts=$ARKET_ARTIFACTS
mkdir -p "$artifacts"/{tmp,go-build-cache,go-mod-cache,npm-cache}
if [[ -z ${TMPDIR:-} ]]; then
  exec bash scripts/with-test-tmp.sh "$artifacts/tmp" "scripts/check.sh" "$@"
fi
export GOTMPDIR="${GOTMPDIR:-$TMPDIR}"
export GOCACHE="${GOCACHE:-$artifacts/go-build-cache}" GOMODCACHE="${GOMODCACHE:-$artifacts/go-mod-cache}"
export npm_config_cache="${npm_config_cache:-$artifacts/npm-cache}"
node scripts/prepare-nostr.mjs
node scripts/prepare-strfry.mjs
mkdir -p .local
tmp_root="${TMPDIR:-.local}"
image='postgres:17-alpine@sha256:dc17045ccfd343b49600570ea734b9c4991cf1c3f3302e67df51e3b402dd55c4'
container="arket-go-check-$$"
relay_pid=""
relay_db="$tmp_root/check-relay-$$"
relay_ready="$tmp_root/check-relay-$$.ready"
relay_log="$tmp_root/check-relay-$$.log"
export ARKET_BOARDING_FIXTURE="$tmp_root/check-fixture-$$"
cleanup() { if [[ -n "$relay_pid" ]]; then kill "$relay_pid" >/dev/null 2>&1 || true; wait "$relay_pid" 2>/dev/null || true; fi; rm -rf "$relay_db" "$relay_ready" "$relay_log" "$ARKET_BOARDING_FIXTURE"; docker rm -f "$container" >/dev/null 2>&1 || true; }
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
# Isolated native relay: no coordinator business logic or public publication.
node scripts/relay.mjs --db "$relay_db" --ready-file "$relay_ready" >"$relay_log" 2>&1 &
relay_pid=$!
limit=$((SECONDS + 20))
until [[ -s "$relay_ready" ]]; do if (( SECONDS>=limit )); then cat "$relay_log"; exit 1; fi; sleep 0.1; done
export ARKET_SERVICE_RELAYS=$(cat "$relay_ready")
node --test scripts/qualify.test.mjs
npm run generate
(cd server && go build -trimpath -o "$ARKET_BOARDING_FIXTURE" ./test/boarding-fixture)
npm test
npm run package
# Go's cache does not track the TypeScript fixtures launched by Go tests.
(cd server && go test -race -count=1 ./...)
# Exercise the mainnet funding, recovery and signer rules with local fixtures.
(cd server && go test -count=1 -tags arket_mainnet \
  -run '^Test.*(WalletCoordinatorFundingBoundaries|Renew|Refresh|SignerRotation|SponsoredEscrow|SweptMakerBond)' \
  ./internal/market ./internal/store ./internal/ark ./internal/httpapi)
(cd server && go test -race -count=1 -run 'TestSubscriptionCloseDuringDispatch|TestSubscriptionRealEose|TestSubscriptionTimeoutDoesNotComplete' fiatjaf.com/nostr)
# Public SDK SSE needs Node's EventSource. Cover native maintenance durability,
# retained batch dispatch races, the strict graph-before-disclosure counterexample,
# and competing funded takes with independent escrow returns.
node --experimental-eventsource --import tsx --test --test-concurrency=2 web/test/swept-recovery.ts web/test/sdk-maintenance.ts web/test/bitcoin-dispute-execution.ts web/test/direct-take.ts
npm run test:browser
node scripts/test-web-release.mjs
kill -0 "$relay_pid" # Stock strfry must survive; Go race checks cover Go clients/application.
