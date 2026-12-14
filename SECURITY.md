# Reporting a vulnerability

Use private vulnerability reporting from the repository’s **Security** tab when it is available. If the repository has no private reporting form, contact its maintainer privately before sharing details. If you cannot find a private contact, open a public issue asking for a reporting channel and omit the vulnerability details.

Describe the affected commit, the behavior you observed, and the impact. Use synthetic fixtures and redact credentials, recovery phrases, financial records, and account identifiers from the report. Keep the details private while the maintainer investigates.

For an installed app, include the operating system version, app version or build commit, and whether you selected Direct or Tor. For a suspected Tor routing issue, say which operation continued after the interruption and how you observed the outgoing connection. Use a disposable Mutinynet wallet and a relay you control. A short, redacted sequence of observations is enough. Keep wallet backups, private keys, signing material, authorization headers, and raw traffic captures out of the report.

Reports about the browser wallet, installed apps, coordinator, relay, and build or distribution workflows are all in scope.

## Escrow and recovery reports

Include the network, trade stage, participant roles, and whether the affected output was an unpaired deposit, paired escrow or a renewal. The [signing rules](ARCHITECTURE.md#wallet-funded-ark-escrow) distinguish the maker deposit timeout from paired escrow. For a payout discrepancy, describe which wallet or coordinator check accepted the changed terms.

For a recovery issue, distinguish a saved request from a confirmed spend. Include whether the wallet had the signed checkpoints and transaction ancestry. Keep signed transactions, Lightning preimages, dispute evidence and backup bundles private.

## Protecting local data

Store persistent coordinator keys, database credentials, signing material and bot tokens outside the checkout. Protect the key directory and its backups. The coordinator can create `.standing` and `.service` files alongside the arbiter key. Keep those files together when moving or backing up an installation.

Use synthetic accounts for screenshots and tests. Supply test wallet credentials through a private pipe. Keep wallet profiles, diagnostics, terminal logs and local service descriptors out of issues, build downloads and source archives. Treat `.local/` and `.work/` as private. Git ignore rules do not protect a copy of the whole directory.

If a credential was shared, revoke or rotate it with the relevant service. Coordinate wallet and signing key changes with the operator to preserve access to existing funds.
