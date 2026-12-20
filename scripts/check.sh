#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/test-services.sh
start_test_services
node --test scripts/qualify.test.mjs scripts/native-*.test.mjs
node scripts/check-chain-profiles.mjs
npm run generate
build_boarding_fixture
npm test
npm run package
npm run build:cli
npm run test:cli
# Acceptance requires every TypeScript and native relay fixture.
export ARKET_REQUIRE_INTEGRATION=1
# Go's cache does not track the TypeScript fixtures launched by Go tests.
(cd server && go test -race -count=1 ./...)
# Exercise the mainnet funding, recovery and signer rules with local fixtures.
(cd server && go test -count=1 -tags arket_mainnet \
  -run '^Test.*(DatabaseDeploymentBoundary|SharedVector|LiveWalletFeatures|FrontendEntryRevalidatesWithoutDisablingHashedAssetCaching|WalletCoordinatorFundingBoundaries|Renew|Refresh|SignerRotation|SponsoredEscrow|SweptMakerBond|BitcoinDisputeExactAuthorityReceipt)' \
  ./internal/market ./internal/store ./internal/ark ./internal/httpapi)
(cd server && go test -race -count=1 -run '^TestSubscriptionCloseDuringDispatch$' fiatjaf.com/nostr)
# Public SDK SSE needs Node's EventSource. Cover native maintenance durability,
# registration races, the strict graph-before-disclosure counterexample,
# and competing funded takes with independent escrow returns.
node --experimental-eventsource --import tsx --test --test-concurrency=2 web/test/swept-recovery.ts web/test/sdk-maintenance.ts web/test/bitcoin-dispute-execution.ts web/test/direct-take.ts
npm run test:browser
node scripts/test-web-release.mjs
kill -0 "$relay_pid" # Stock strfry must survive; Go race checks cover Go clients/application.
