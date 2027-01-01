#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Local qualification always runs the full sequence. Actions supplies the
# signed preview and runs the browser and release checks in separate jobs.
if (( $# > 1 )) || [[ $# == 1 && $1 != --ci-go && $1 != --ci-integration ]]; then
  echo 'Usage: scripts/check.sh [--ci-go | --ci-integration]' >&2
  exit 2
fi
source scripts/test-services.sh
start_test_services
if [[ ${1:-} != --ci-go ]]; then
  node scripts/run-tests.mjs scripts/run-tests.test.mjs scripts/qualify.test.mjs scripts/native-*.test.mjs
  node scripts/check-chain-profiles.mjs
  npm run generate
  # Run the pairing program in the operator VM without shipping that VM.
  (cd contracts/test && go test -mod=readonly -count=1 .)
  build_boarding_fixture
  npm test
  if [[ $# == 0 ]]; then npm run package; fi
  npm run build:cli
  npm run test:cli
fi

# Both jobs require the TypeScript wallet fixtures and native relay.
export ARKET_REQUIRE_INTEGRATION=1
if [[ ${1:-} != --ci-integration ]]; then
  (
    cd server
    # Each wallet scenario owns its database and Node process. Limit concurrent
    # fixtures and reuse compiled modules only for the lifetime of this run.
    export NODE_COMPILE_CACHE="$test_work/node-compile-cache"
    # Go's cache does not track the TypeScript fixtures launched by Go tests.
    suite=(go test -race -count=1 -parallel=2)
    api=./internal/httpapi
    # The ten-minute Go deadline covers an entire package. Distribute the
    # wallet-backed API cases across bounded runs, sharing the same services.
    api_path=$(go list -race "$api")
    go list -race ./... | grep -vxF "$api_path" | xargs "${suite[@]}"
    go test -race -list '^(Test|Fuzz|Example)' "$api" | awk -v batches=8 '
      /^(Test|Fuzz|Example)/ {
        i = n++ % batches
        group[i] = group[i] (group[i] ? "|" : "") $0
      }
      END {
        if (!n) exit 1
        for (i = 0; i < batches && i < n; i++) print "^(" group[i] ")$"
      }
    ' > "$test_work/api-groups"
    while IFS= read -r group; do
      "${suite[@]}" -run "$group" "$api" </dev/null
    done < "$test_work/api-groups"
    # Exercise the mainnet funding, recovery and signer rules with local fixtures.
    go test -count=1 -parallel=2 -tags arket_mainnet \
      -run '^Test.*(DatabaseDeploymentBoundary|SharedVector|LiveWalletFeatures|FrontendEntryRevalidatesWithoutDisablingHashedAssetCaching|WalletCoordinatorFundingBoundaries|Renew|Refresh|SignerRotation|SponsoredEscrow|SweptMakerBond|BitcoinDisputeExactAuthorityReceipt)' \
      ./internal/market ./internal/store ./internal/ark ./internal/httpapi
    go test -race -count=1 -run '^TestSubscriptionCloseDuringDispatch$' fiatjaf.com/nostr
  )
fi
if [[ ${1:-} != --ci-go ]]; then
  # Public SDK SSE needs Node's EventSource.
  node --experimental-eventsource --import tsx scripts/run-tests.mjs web/test/swept-recovery.ts web/test/sdk-maintenance.ts web/test/bitcoin-dispute-execution.ts web/test/direct-take.ts
fi
if [[ $# == 0 ]]; then
  npm run test:browser
  node scripts/test-web-release.mjs
fi
kill -0 "$relay_pid" # Stock strfry must survive; Go race checks cover Go clients/application.
