#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Local qualification always runs the full sequence. Actions supplies the
# signed preview and runs the browser and release checks in separate jobs.
if [[ $# -gt 0 && ( $# != 1 || $1 != --ci-core ) ]]; then
  echo 'Usage: scripts/check.sh [--ci-core]' >&2
  exit 2
fi
source scripts/test-services.sh
start_test_services
node --test scripts/qualify.test.mjs scripts/native-*.test.mjs
node scripts/check-chain-profiles.mjs
npm run generate
build_boarding_fixture
npm test
if [[ $# == 0 ]]; then npm run package; fi
npm run build:cli
npm run test:cli
# Acceptance requires every TypeScript and native relay fixture.
export ARKET_REQUIRE_INTEGRATION=1
(
  cd server
  # Each wallet scenario owns its database and Node process. Limit concurrent
  # fixtures and reuse compiled modules only for the lifetime of this run.
  export NODE_COMPILE_CACHE="$test_work/node-compile-cache"
  # Go's cache does not track the TypeScript fixtures launched by Go tests.
  go test -race -count=1 -parallel=2 ./...
  # Exercise the mainnet funding, recovery and signer rules with local fixtures.
  go test -count=1 -parallel=2 -tags arket_mainnet \
    -run '^Test.*(DatabaseDeploymentBoundary|SharedVector|LiveWalletFeatures|FrontendEntryRevalidatesWithoutDisablingHashedAssetCaching|WalletCoordinatorFundingBoundaries|Renew|Refresh|SignerRotation|SponsoredEscrow|SweptMakerBond|BitcoinDisputeExactAuthorityReceipt)' \
    ./internal/market ./internal/store ./internal/ark ./internal/httpapi
  go test -race -count=1 -run '^TestSubscriptionCloseDuringDispatch$' fiatjaf.com/nostr
)
# Public SDK SSE needs Node's EventSource. Cover native maintenance durability,
# registration races, the strict graph-before-disclosure counterexample,
# and competing funded takes with independent escrow returns.
node --experimental-eventsource --import tsx --test --test-concurrency=2 web/test/swept-recovery.ts web/test/sdk-maintenance.ts web/test/bitcoin-dispute-execution.ts web/test/direct-take.ts
if [[ $# == 0 ]]; then
  npm run test:browser
  node scripts/test-web-release.mjs
fi
kill -0 "$relay_pid" # Stock strfry must survive; Go race checks cover Go clients/application.
