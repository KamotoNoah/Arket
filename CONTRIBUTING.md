# Contributing to Arket

Use the [local setup guide](README.md) and test with synthetic data on an isolated database and relay. Reuse the existing wallet and coordinator entry points. Keep wallet keys, signing material, live account records, and provider credentials out of source, fixtures, and logs.

- Run `npm run typecheck` and the tests for the behavior you changed.
- Run `npm run generate` when you change the API contract and include the generated changes.
- Run `./scripts/check.sh` for changes that span the wallet, coordinator, or recovery lifecycle.
- Use [Architecture](ARCHITECTURE.md) for financial and recovery boundaries and the [glossary](GLOSSARY.md) for domain terms.

## Qualifying a release

Run `npm run qualify -- <commit>` on Linux with Docker and Chromium available. The command checks out the commit in a disposable worktree, installs its locked dependencies, provisions Bitcoin Core 29.2 for regtest, and runs the full acceptance suite. A pass publishes the tested web/service archive, commit ID, log, and SHA-256 manifest under `$ARKET_ARTIFACTS/qualification/<full-commit>/`. Failed runs retain their logs in the adjacent run directory. Verify the published files with `sha256sum -c SHA256SUMS` there.

Coordinated Linux and Android builds consume that archive and build the apps from the same commit. Manual native CI releases depend on acceptance for their workflow commit. Local development previews can still be built directly. An ordinary preview build or a focused test run supplies no release qualification.

The recovery checks spend synthetic proceeds after restoring the taker's wallet, including competing takes, a maker funding timeout, and a dispute following renewal. The Bitcoin Core tests also exercise a missed checkpoint reclaim deadline. The generated wallet/coordinator cases compare admission, exact payouts, no-show splits, and the limiting input expiry on each side of a boundary.

Follow [the security reporting instructions](SECURITY.md) for vulnerabilities.
