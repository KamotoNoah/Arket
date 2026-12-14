# Contributing to Arket

Use the [local setup guide](docs/setup.md#local-development) and test with synthetic data on an isolated database and relay. Reuse the existing wallet and coordinator entry points. Keep wallet keys, signing material, live account records, and provider credentials out of source, fixtures, and logs.

- Run `npm run typecheck` and the tests for the behavior you changed.
- Run `npm run generate` when you change the API contract and include the generated changes.
- After editing [escrow contracts](contracts/), run `npm run generate:contracts` and include the generated wallet and coordinator files. Verify them with `npm run check:contracts`.
- `npm ci` verifies the pinned Arkade SDK and Swap packages. Run `npm run sdk:verify` to repeat that check.
- Run `./scripts/check.sh` for changes that span the wallet, coordinator, or recovery lifecycle.
- Use [Architecture](ARCHITECTURE.md) for financial and recovery boundaries and the [glossary](GLOSSARY.md) for domain terms.

## Qualifying a release

For deployment builds, set [the network release profiles](docs/setup.md#release-status) before qualification. Without them the package checks use test keys and example origins.

Run `npm run qualify -- <commit>` on Linux with Docker and Chromium available. The command checks out the commit in a disposable worktree, installs its locked dependencies, provisions Bitcoin Core 29.2 for regtest, and runs the full acceptance suite. A pass publishes the tested web/service archive, commit ID, log, and SHA-256 manifest under `$ARKET_ARTIFACTS/qualification/<full-commit>/`. Failed runs retain their logs in the adjacent run directory. Verify the published files with `sha256sum -c SHA256SUMS` there.

Coordinated Linux and Android builds consume that archive and build the apps from the same commit. Keep the local run directory private. The downloadable CI bundle contains the two network-specific archives, their commit ID and a separate checksum manifest. It omits the unpinned development bundle and the diagnostic log.

Manual native CI releases depend on acceptance for their workflow commit. Android release signing takes place on a fresh runner after the build. The signing job receives the unsigned APK and checks its signature and alignment after signing. Local development previews can still be built directly. An ordinary preview build or a focused test run supplies no release qualification.

The recovery checks spend synthetic proceeds after restoring the taker's wallet, including competing takes, a maker funding timeout, and a dispute following renewal. The Bitcoin Core tests also exercise a missed checkpoint reclaim deadline. The generated wallet/coordinator cases compare admission, exact payouts, no-show splits, and the limiting input expiry on each side of a boundary.

Follow [the security reporting instructions](SECURITY.md) for vulnerabilities.
