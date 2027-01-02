# Network profiles and release verification

**Bitcoin mainnet** uses real funds. Use **Mutinynet** for development and testing.
A release binds the web app, installed apps and coordinator to one deployment.
To check a coordinator without starting it, run `./arket -release-profile` in the
extracted package and compare both values with the table below.

The two builds use [separate loopback ports](setup.md#ports-and-frontend-tools) for
the wallet and optional dashboard. Keep their public origins separate too.
Changing a port or relay cannot change the compiled network. For loopback relays, a pinned
browser build accepts only its own secure `/relay` and `/recovery-relay` routes. An installed app accepts
only loopback routes explicitly included in its Direct connection descriptor.

## Two deployments

| Boundary | Bitcoin mainnet | Mutinynet |
| --- | --- | --- |
| Example web origin | `https://market.example` | `https://mutinynet.market.example` |
| Coordinator build | `-tags arket_mainnet` | Default build |
| Wire network and coordinator | `mainnet`, `arket-mainnet-v1` | `mutinynet`, `arket-local-v1` |
| SDK network, Ark address and Lightning invoice | `bitcoin`, `ark1…`, `lnbc…` | `mutinynet`, `tark1…`, `lntbs…` |
| Exit delay | 605,184 seconds | 2,048 seconds |
| Installed edition | `org.arket.mainnet` | `org.arket.wallet` |

Build a [pinned release](setup.md#build-a-pinned-browser-release) for each deployment. The `ARKET_WEB_RELEASE` descriptor contains the HTTPS origin, optional [HTTP v3 onion origin](README.md#browser-wallet-and-relay-on-one-onion), network, coordinator ID and public service key. For indexed fee addresses, configure `-treasury-descriptor` at coordinator startup. [Packaging](../scripts/package.sh) selects the coordinator build tag and embeds the descriptor. Verify the extracted binary with `./arket -release-profile`.

Use separate service and arbiter keys, standing issuers, PostgreSQL databases and roles, relay processes and stores, backup locations and credentials. Verify each deployment against its own identity after restore. Provision secrets outside public descriptors and web builds.

## Deployment boundaries

**1. Database isolation.** Each coordinator reads the same [schema names](../server/internal/store/schema.sql) within its own database. Two users sharing a database would also share the order book, receipts, chat, reservations and standing state. [Provision](../server/db/provision.sql) a fresh database and role per deployment. [Startup](../server/cmd/arket/main.go) checks the network and coordinator marker before initializing the schema or seeding fixtures. [Development Compose](../compose.yaml) uses trust authentication and a fixed host directory. Changing its project name alone reuses that directory.

**2. Signing and startup.** Mainnet requires a fixed public HTTPS origin, configured service relays, existing private service and arbiter keys matching distinct public pins and existing standing keys at the arbiter key path plus `.standing`. It rejects fixtures, fixture clock offsets and isolated dispute mode. The [reverse proxy](setup.md#dashboard-and-https) terminates TLS and preserves the public hostname. If enabled, the Amber dashboard has its own listener, origin and authentication key. Inspect [startup](../server/cmd/arket/main.go), [standing issuers](../server/internal/market/reputation.go), [channel authentication](../server/internal/httpapi/channel.go) and [trade signing](../api/signing.md).

**3. Chain and browser identity.** A [pinned browser](../web/src/release.ts) checks its origin and a fresh same-origin `/service.json` before loading the wallet. A missing or mismatched descriptor blocks that startup, including offline unlock. The [wallet configuration](../server/internal/httpapi/wallet_network.go) includes the chain and market identity. [Wallet keys](../web/src/wallet/keys.ts) use network-specific Bitcoin derivation and deployment-specific account, recovery and trade keys. A host move requires a verified restore with the [phrase and recovery locations](../web/src/help/guides/wallet/backups.md). A redirect cannot move browser storage.

**4. Contract and provider policy.** The [mainnet](../server/internal/deployment/mainnet.go), [Mutinynet](../server/internal/deployment/mutinynet.go) and [wallet](../web/src/deployment.ts) profiles pin each network’s signer, provider, exit delay and forfeit script. Mainnet also pins the boarding delay, checkpoint script and forfeit address. Startup checks mainnet provider identity and Bitcoin genesis. Compare profiles with `node scripts/check-chain-profiles.mjs`. Before changing a pin, verify the successor independently and move the previous key to the front of the retired list in both profiles. Check Ark’s advertised migration cutoff and requalify the other profile values. Rehearse rotation, failed registration recovery, settlement and fee-address verification with a disposable wallet. A provider announcement alone cannot activate a key. Existing paired escrows require a participant’s signature for migration while the old key is still accepted.

**5. Escrow.** The [contracts](../contracts/) and [compiler](../scripts/compile-contracts.mjs) produce shared wallet and coordinator checks. The publication deposit has a separate timeout. Once secured, escrow has two physical outputs covering three contributions. The seller’s deposit and principal share one output. The buyer’s deposit occupies the other. Both release paths check exact inputs, recipients and fees. The wallet and coordinator perform these payout checks. The [Bitcoin spending paths](../CONTRACTS.md#2-what-the-escrow-contract-actually-is) have their own signature and delay rules.

**6. Relays and installed packages.** The [relay policy](../server/cmd/relay-policy/main.go) admits event kinds used on both networks. Separate managed routes and storage prevent accidental cross-publication and disclosure of recovery metadata. Use two or three independent [recovery routes](README.md#run-arkets-relay). A single service route does not advertise a recovery set in normal operation. Verify NIP-42 identities, WebSocket upgrades, exact host routing and [content security policy](../server/internal/httpapi/api.go) for each origin. The [native validator](../scripts/native-bootstrap.mjs) and [edition script](../scripts/native-edition.mjs) support both networks. Test each package’s Direct and Tor routes, private storage, installation ID and update channel.

## Provider qualification

| Dependency | Current integration | What to verify for the release |
| --- | --- | --- |
| Ark operator and indexer | [Browser SDK](../web/src/wallet/ark.ts) and [Go transport](../server/internal/ark/transport.go) | Confirm the signer independently. Compare both transports’ network, signer, checkpoint, dust, weight and fee policy. Observe both escrow outputs and their replacements through the live indexer. |
| Bitcoin reader and broadcaster | [Exit collection](../web/src/wallet/exit.ts) and [verifier](../server/internal/bitcoin/exit.go) | Verify chain identity, fees, outspends, median time, package broadcast and confirmation. Use a known post-genesis checkpoint to distinguish Mutinynet from other signets in isolation tests. |
| Lightning | [Arkade Money receiver](../web/src/wallet/lnurl-receiver.ts), [invoice validation](../web/src/wallet/invoice.ts) and [outgoing swaps](../web/src/wallet/lightning.ts) | Exercise an invoice and reusable link through incoming Ark credit. For outgoing swaps test quote, unified HTLC funding, lost replies, restart, settlement, refund and saved Bitcoin recovery. |
| Wallet renewal | [Online maintenance](../web/src/wallet/sdk-maintenance.ts) and [executor registration](../web/src/wallet/ark.ts) | Qualify a live renewal, fee limits, offline coverage, restore, and exclusions for trades or unfinished payments. |

### What the signer check establishes

The [executor check](../scripts/executor-watch.mjs) compares the network and
signer advertised by the operator and executor with the wallet release. Record
enclave attestation separately. A matching public key alone cannot establish
which software used it.

1. Independently build the reviewed [arkd signer revision](https://github.com/arkade-os/arkd/blob/v0.9.29/flake.nix) on x86_64 Linux. Run `nix build .#eif-prod` for mainnet or `nix build .#eif-mutinynet` for Mutinynet. Read the expected image measurement from `result/pcr.json` under `PCR0`. The setting `ENCLAVE_PREVIOUS_PCR0` identifies the preceding image.
2. Connect to the signer's enclave endpoint with a fresh [enclave client](https://github.com/ArkLabsHQ/enclave/blob/v0.4.0/README.md#go-client) configured with `ExpectedPCR0`. Use `GRPCConn` to verify the Nitro attestation, nonce, measurement and TLS binding. Call [`/signer.v1.SignerService/GetPubkey`](https://github.com/arkade-os/arkd/blob/v0.9.29/api-spec/protobuf/signer/v1/service.proto) over that connection and compare `pubkey` with the [network's signer pin](../web/src/deployment.ts).
3. Record **unattested** if the endpoint, evidence or expected measurement is unavailable. Record **failed** for an invalid attestation or a measurement or key mismatch.

The referenced builds import existing keys. Even a successful check cannot
establish that only this enclave holds the key.

## Release checks

Record results for the actual commit, package digests, service identities and provider
versions. [Automated qualification](setup.md#release-status) uses isolated fixtures.
Keep funded settlement and recovery evidence separate from build logs and omit private
keys, wallet identifiers, signed transactions and trade details from public reports.

1. **Verify both builds.** Run the [release checks](setup.md#release-status) with the intended public descriptors. Confirm their independent [startup and rejection cases](../scripts/test-web-release.mjs). Keep public-network runs separately authorized.
2. **Rehearse isolation and restore.** Use synthetic wallets and separate disposable stores. Verify the table below. Restore keys, PostgreSQL and relay backups independently. Check standing issuance, multipart recovery, a pending payment and a saved trade after restart and loss of one replica.
3. **Exercise local escrow.** Run [regtest qualification](setup.md#local-escrow-regtest) and browser acceptance. Check competing takes, independent returns, missed funding, cooperative cancellation, two-output release, free renewal while the buyer is offline, paid renewal consent and dispute settlement. Reconcile missing provider replies against the original operations.
4. **Verify funded mainnet settlement and recovery.** Agree on amounts using the configured minimum, dust and fees. Verify both maker roles, wallet restore and actual payout observation. Exercise the operator-opened Bitcoin path for one ruling through trader approval, handoff and confirmation. Check the [Bitcoin dispute and swept escrow limits](../ARCHITECTURE.md#bitcoin-dispute-payouts-and-swept-escrow) before admitting trades.
5. **Rehearse independent rollout and rollback.** Verify a way to pause new offers and takes while participants finish, withdraw or recover. Preserve signed attempts, keys, accepted receipts, reservations and relay history. Reconcile against current financial state before resuming. Monitor `/healthz` for liveness and `/readyz` for database and relay readiness, plus expiry headroom, backup lag, pending operations and disk capacity.

### Evidence required for isolation

| Exercise | Passing result |
| --- | --- |
| Open both sites in one browser with the same synthetic phrase and overlapping fixture IDs. | Listings, chat, private trades, operator views, activity, reservations and standing stay separate across reload and reconnect. |
| Exchange signed commands, session proofs, rates, matches, standing passes, recovery records and rulings in both directions. | The receiving deployment rejects foreign authority. No foreign trade, signature, credit or provider dispatch appears. |
| Swap database URLs, pinned keys, bundles, descriptors and provider responses in a controlled deployment. | The relevant identity check fails. A provider outage never switches networks. A missing descriptor blocks pinned browser startup. |
| Supply foreign payment addresses, invoices, mixed Bitcoin payment requests and exit packages. | The UI, worker, coordinator and Bitcoin verifier reject foreign inputs at their respective checks. |
| Restore a current-format test account on another origin of its own deployment. | The original receipts and reservations verify, unfinished work resumes once and the sibling deployment stays independent. |
