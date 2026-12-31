# Contributing to Arket

Read the [code of conduct](CODE_OF_CONDUCT.md). For a first change, describe the issue,
the behavior you expect and how a reviewer can reproduce it. Include the network
and build type for wallet or deployment changes.

Use the [local setup guide](docs/setup.md#local-development) and test with synthetic data on an isolated database and relay. Reuse the existing wallet and coordinator entry points. Keep wallet keys, signing material, live account records, and provider credentials out of source, fixtures, and logs.

- Run `npm run typecheck` and the tests for the behavior you changed.
- Run `npm run generate` when you change the API contract and include the generated changes.
- After editing [escrow contracts](contracts/), run `npm run generate:contracts` and include the generated wallet and coordinator files. Verify them with `npm run check:contracts`.
- `npm ci` verifies the pinned Arkade SDK and Swap packages. Run `npm run sdk:verify` to repeat that check.
- Run `./scripts/check.sh` for changes that span the wallet, coordinator, or recovery lifecycle.
- Use [Architecture](ARCHITECTURE.md) for financial and recovery boundaries and the [glossary](GLOSSARY.md) for domain terms.

## Updating dependencies

Review and apply dependency updates manually.

Run `npm audit --omit=dev` on the release commit before tagging. Quick checks and release qualification run the same audit before installation. The [daily production audit](.github/workflows/production-audit.yml) checks the default branch for new advisories even when the lockfile stays unchanged.

If npm reports no automatic fix, use `npm explain <package>` after `npm ci` to find which dependency requires it. Prefer an upstream update. If a parent pins a vulnerable version, test a compatible patch with an override scoped to that parent. Commit the manifest and lockfile together, rerun the audit and affected tests, and remove the override once the parent accepts the patch.

After changing Go dependencies, run `go mod tidy` and `go mod verify` in `server/`. Commit changes to `go.mod` and `go.sum` together. CI checks the module graph and verifies the downloaded modules.

The [weekly dependency watch](.github/workflows/dependency-watch.yml) keeps one GitHub issue for Lightning solver changes, Nostr revisions, compatible TypeScript majors and OSV advisories on the three watched packages. Run `node scripts/dependency-watch.mjs` after `npm ci` to see the same report locally without writing to GitHub.

- **Lightning** — Compare the SDK registry and fresh signed announcements against the [bundled mainnet card](web/src/wallet/mainnet-solver.json) and the [Mutinynet review baseline](scripts/solver-watch.mjs). Review signer, relay, fees and bounds before updating either. Keep the mainnet card intact because its signature covers all markets. Arket uses only its Lightning route. Test with `node --test scripts/dependency-watch.test.mjs` and `node --import tsx --test web/src/wallet/receiving.test.ts`.
- **Nostr** — Run `node scripts/nostr-upstream.mjs <version>` to check how the [subscription patch](patches/nostr-subscription.patch) applies. Review the upstream change before updating the [pin](patches/nostr-subscription.json), `server/go.mod` and the patched subset under `server/third_party/nostr`. Run the script without arguments to verify the upstream checksum, patched tree and subset. Run the [offline Go checks](docs/setup.md#tests), including the close-during-dispatch regression test against the patched client.
- **TypeScript** — Review the compiler and `openapi-typescript` together. Check the new pair with `npm ci`, `npm run generate` and `npm run typecheck`.

## Checking live executors

[Executor compatibility](.github/workflows/executor-watch.yml) runs daily at 06:17 UTC and on demand. It reads public operator and executor metadata for mainnet and Mutinynet, runs the wallet’s discovery checks with a public test key and checks that the SDK’s renewal and boarding templates are active. It never queries balances or registers a delegation.

A failed run identifies the network and check in the Actions summary. It cannot block qualification or publication. To reproduce it after `npm ci`, run `node --import tsx scripts/executor-watch.mjs`.

## Qualifying a release

For deployment builds, set [the network release profiles](docs/setup.md#release-status) before qualification. Without them the package checks use test keys and example origins.

Run `npm run qualify -- <commit>` on Linux with Docker and Chromium available. The command checks out the commit in a disposable worktree, installs its locked dependencies, provisions Bitcoin Core 29.2 for regtest, and runs the full acceptance suite. A pass writes the tested archives, commit ID, log and SHA-256 manifest under `$ARKET_ARTIFACTS/qualification/<full-commit>/`. Failed runs retain their logs in the adjacent run directory. Verify the local files with `sha256sum -c SHA256SUMS` there.

Keep the local run directory private. The [coordinated development helper](scripts/build-coordinated.sh)
uses only the unpinned Mutinynet archive. The GitHub `ci-fixtures-*` download contains two
network-specific archives with example origins and keys. Never deploy them. For a real
release, [build with your own pins](docs/setup.md#build-and-run-the-app-bundle) and
verify the network, commit and checksums before distribution.

Manual native CI releases depend on acceptance for their workflow commit. Android release signing takes place on a fresh runner after the build. The signing job receives the unsigned APK and checks its signature and alignment after signing. Local development previews can still be built directly. An ordinary preview build or a focused test run supplies no release qualification.

The recovery checks spend synthetic proceeds after restoring the taker's wallet, including competing takes, a maker funding timeout, and a dispute following renewal. The Bitcoin Core tests also exercise a missed checkpoint reclaim deadline. The generated wallet/coordinator cases compare admission, exact payouts, no-show splits, and the limiting input expiry on each side of a boundary.

Follow [the security reporting instructions](SECURITY.md) for vulnerabilities.
