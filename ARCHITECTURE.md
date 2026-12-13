# Architecture

Package manifests, source and tests are the implementation reference. The current
product runs on Mutinynet. App and
relay-proxy requests must match the accessed host (or explicit `-origin` override); no
wildcard CORS. TLS proxies preserve `Host`. Marketplace calls use authenticated Nostr
envelopes, not cookies. Loopback HTTP serves local assets and bootstrap. Changing origin
does not move a browser vault. The same signing, fee consent and recovery rules
apply during development and testing.

For a guided explanation of component responsibilities, escrow signatures and Nostr
authority, start with [How Arket works](docs/README.md). This file remains the policy reference.

### Installed client

The private Linux and Android Tauri shells bundle the same worker and frontend,
without the trade lab. They use a build-trusted public Mutinynet descriptor with
absolute WSS routes. Linux development can use loopback WS. Browser origin checks
and the coordinator's authority are unchanged. Each installed WebView has its own profile. On Android, the bundled app
uses the stable `https://tauri.localhost` origin and excludes app data from OS
backup and device transfer. Use authenticated restore, not a vault copy or concurrent
spending from both profiles.

Build the web app, Linux and Android from the same source snapshot for each
coordinated release. Keep wallet and marketplace behavior aligned and point all
three at the same Mutinynet coordinator. Relay URLs can differ by platform.
The coordinated build requires both installed route options and a non-loopback
WSS address for Android Direct. Standalone qualification builds may use a single route.
Check Android Direct reachability from the device before distributing the APK.

The shell alone owns the installation's connection choice. It is asked on first run
and again after every logout, which clears the saved choice, closes the wallet
(keeping Arti's process-wide rule on Android) and opens nothing until the choice
is made. On Linux the shell
starts an app-owned Arti SOCKS listener before opening the wallet WebView in Tor
mode, with no automatic Direct fallback. The Linux menu opens connection settings in the wallet window so route changes and
Tor reset can use its current worker. Deliberate changes refuse while wallet effects
are active, then lock and remove both saved-session halves before restarting or
closing. Ordinary process exit and eviction do not take this path; exact pending
operations are retained. The Linux Tor worker opens
its existing coordinator channel in the background after that choice, while local
unlock stays independent. Its SOCKS-to-WebSocket opening attempt is bounded at 30
seconds; the live `EOSE` budget, 20-second service request deadline and exact financial
recovery are unchanged. Live wallet configuration and coordinator reads wait for the
first `EOSE`. A relay `EOSE` is transport readiness, not authentication or recovery.

The shared coordinator loader handles routes for all clients. An onion web origin
uses advertised onion relays, putting its same-origin `/relay` first if present, without
inferring that the browser will proxy clearnet destinations. An installed shell may mark
its wallet as proxied only after setting the real proxy; onion routes then come first and
ordinary WSS routes remain eligible through that proxy. Without either signal, use ordinary
advertised routes. The native build may set `ARKET_NATIVE_TOR_RELAY` to the complete
Tor route list for the same pinned coordinator.

The Android app reaches the Arket relay through Direct WSS or the onion service.
The APK opens its wallet after the user chooses a route.
With stock Arti bundled, Tor applies one process-wide WebView
SOCKS rule without bypasses before opening the Tor wallet page. A saved Tor choice starts
Arti and applies that rule during native setup, then opens the wallet directly; a failed
start opens the setup page with no Direct fallback. Both shells show the startup
screen until Arti is functional or the worker receives a relay response over Tor.
The wallet then opens and shows available local data. The relay connection continues
in the background and its readiness still gates live coordinator reads. The screen
uses an indeterminate bar until Arti reports its bootstrap percentage. The shells read
the stock executable's `arti_client::status` lines without storing them. After startup
the top-bar indicator shows relay progress and offers a retry through the current proxy.
Connection settings can be
inspected without locking or reopening the vault. Changing routes saves the choice and
closes the app so reopening starts a new process with no retained sockets. Without a
supported proxy and bundled executable Android cannot select Tor, and a previously selected
Tor mode fails closed instead of opening Direct. Neither shell has a native signer or
HTTP/WebSocket executor.

Android biometric unlock is an optional local vault access method. Explicit password
enrollment verifies the existing vault in the wallet worker independently of network
opening and the financial queue. The Android device-vault
bridge (`native/android/DeviceVault.kt`) wraps only the current vault’s AES key. The password,
recovery phrase and signing keys stay outside the bridge. The Android Keystore key is non-exportable,
hardware-backed and bound to that vault instance. Each use requires strong biometric authentication.
No device-PIN
substitution or payment authorization. Enrollment is offered as a step after Create and
Restore (or by sending the user to Android's own biometric enrollment when none is
enrolled), and with access enabled the locked screen prompts once per launch and on each
explicit unlock; a cancelled, invalidated or unavailable prompt is not re-shown
automatically and leaves password unlock available; removal or logout deletes the
wrapping key.

## Ownership and code map

One Go coordinator/arbitrator owns the PostgreSQL market state. The React/Vite app
communicates with it over Nostr; static hosting/bootstrap can be colocated or separate.
Fresh stores use the canonical current schema atomically. Reopening validates current
trade and standing columns with read-only queries and skips DDL, neither replaying
historical `ALTER` migrations nor resetting existing data.

One browser worker owns an unlocked SDK wallet, one `createSwapClient` and the SDK's
ordinary maintenance manager. An unlocked session persists on its device until the
chosen idle deadline (`web/src/wallet/reload-session.ts`: 5, 15 or 30 minutes, 1, 4, 12
or 24 hours, or only on explicit lock): the phrase is sealed under a fresh random
ticket, the capsule is stored in the vault record wrapped by a non-extractable key
beside it, and the ticket with the last trusted activity is kept in local storage.
Reloads, OS tab or WebView eviction, backgrounding and reopening the app or browser
continue the same unlocked wallet after reacquiring the local writer lock. Explicit
lock, logout and an expired deadline delete both halves; a capsule without a valid
ticket, or a deadline that passed while closed, returns to password or biometric
unlock. This is the accepted tradeoff for staying open: the device profile holds the
sealed session until the deadline, so a stolen unlocked profile remains spendable for
that window, which the lock option controls. The device-local timeout counts trusted
input across reopenings, and the return address holds only an account-scoped screen
and trade locator that the new session must authorize before displaying.

One writer per browser profile is kept by the local Web Lock: a new tab asking for an
unlocked wallet asks an idle unlocked tab to yield over a `BroadcastChannel`. The
worker checks both queued effects and SDK activity before releasing its Web Lock.
A yielded tab can take over again on foreground focus, using the same saved ticket
and deadline. A busy writer is not interrupted or replaced. Locking discards
keys, sessions and subscriptions in the worker but keeps its relay transport, so the
next unlock reuses open Tor streams. Logout terminates the worker and waits briefly for
its local writer lock to become available before removing the vault. A failed worker also
terminates. Foreground
return restarts relay backoff, dials waiting routes and probes idle sockets
(`wakeCoordinator`, `RecoveryReplicas.wake`), where ordinary reconnects keep their
backoff.

Opening is local-first. The last validated network configuration opens the SDK wallet
at once while its live verification follows over the route (`useCachedWalletNetwork`);
the last balance snapshot, public listings, and the account's encrypted recent
activity and owned trades render before live replies. If no saved projection is
available, the SDK's stored contract reads can supply a display-only first pass once
the SDK wallet opens. The balance reads only unspent Ark outputs through the SDK index.
Activity reads the full contract history. A saved trade room opens when its
account-scoped cached projection is available. A missing projection awaits authenticated coordinator access.
Live observation, snapshot reads and the cursor stream replace
these projections. They do not count as authenticated detail completeness or grant
spending authority: dispatch, consent and recovery checks still read current state.

The coordinator holds market/arbiter service keys, never customer seeds or a wallet
ledger. Retained boarding payloads have only exact receipt/observation and Bitcoin
recovery paths; removing an old execution path never cancels signed records or releases
reservations.

| Responsibility | Existing owner / source |
| --- | --- |
| Vault, keys, local exclusivity | `web/src/wallet/keys.ts`, `web/src/wallet/vault.ts`, `web/src/wallet/storage.ts`, `web/src/wallet/client.ts` |
| Session composition and command routing | `web/src/wallet/worker.ts`, `web/src/wallet/command-admission.ts` |
| SDK connection, exact dispatch policy, Ark-only views | `web/src/wallet/ark.ts`, `web/src/wallet/input-exclusions.ts` |
| Balance, events and lazy Activity | `web/src/wallet/activity.ts` |
| Lightning consent/display and SDK client lifecycle | `web/src/wallet/lightning.ts` |
| SDK batch durability, renewal and boarding | `web/src/wallet/sdk-maintenance.ts` |
| Exact cooperative Bitcoin withdrawal review/receipt | `web/src/wallet/withdrawal.ts` |
| Marketplace consent and execution | `web/src/wallet/trade-runtime.ts`, `web/src/wallet/trade.ts`, `web/src/wallet/financial.ts`, `web/src/wallet/writer.ts` |
| Observer read coalescing, matched follow-up and post-observation retention | `web/src/trade/market-reads.ts`, `web/src/wallet/trade-follow-up.ts` |
| Encrypted storage, replication and coordinator restore | `web/src/wallet/recovery.ts`, `web/src/wallet/recovery-store.ts`, `web/src/wallet/recovery-outbox.ts`, `web/src/wallet/coordinator-recovery.ts` |
| Exit collection and explicit Bitcoin execution | `web/src/wallet/exit-collector.ts`, `web/src/wallet/exit.ts`, `web/src/wallet/bitcoin-recovery.ts`, `web/src/wallet/boarding-recovery.ts` |
| Current-policy Bitcoin dispute verification and delivery | `web/src/wallet/bitcoin-dispute.ts`, `web/src/wallet/operator-delivery.ts`, `web/src/wallet/dispute-deliveries.ts`; operator authorization is per ruling |
| Shared Bitcoin script/graph verifier | `server/internal/bitcoin`; saved exits, dispute packages and independently observed settlement |
| Range, bond and allocation policy | `web/src/trade/terms.ts`, `web/src/trade/model.ts`, `server/internal/market` |
| Operator dashboard and signed case review | `web/src/trade/Arbiter.tsx`, `server/internal/httpapi/arbiter.go` |
| Market state, receipts and streams | `server/internal/market` proposes transitions and rechecks them under the row lock; `server/internal/httpapi` authenticates and observes; `server/internal/store` commits and retains receipts |
| Wire format | `api/openapi.yaml`, `api/signing.md`; generated `web/src/api.gen.ts` and `server/internal/wire/api.gen.go` |

Owners close their subscriptions and reject stale account/connection results.
`web/src/wallet/command-admission.ts` owns contention and the worker's one financial lane,
shared by commands, matched-trade follow-up and exact take recovery, while independent reads and availability
route around that lane. Its handover classification is shared by the client (posted effects)
and the worker (admitted work); neither check substitutes for the other. Owned trade
projections share the worker's membership read with pending-command discovery but can
render before that scan returns. Take discovery runs outside the lane. Each saved take
rechecks its current pending command inside admission, with unreadable records retained
independently of the rest of the batch. `web/src/trade/market-reads.ts` owns in-flight read coalescing
and retry within one observer pass. `web/src/wallet/trade-follow-up.ts` owns unfinished
post-observation retention (`trade-context`, recipient payout preparation and standing
claims) alongside matched-trade follow-up and deferred sync.

`/__dev/trade-lab` (`web/src/dev/trade-lab.tsx`) renders the shared trade, list, review,
preset, backup and activity components with non-payable fixtures and injected in-memory
actions. It never imports the wallet client at runtime or opens storage; its CSP blocks
workers and API/provider/relay connections while allowing local artwork, and only the lab
entry can be framed by its own origin.

`OfferPresets` owns collection editing and retry feedback. `OfferWizard` applies presets
to the current offer draft. Presets use account-scoped encrypted settings (`offerPresets`
in `web/src/wallet/storage.ts`). A preset
holds only editable offer preferences; applying it still requires current validation, rate
review, fresh persona and explicit creation/funding consent. `offerPresets` orders admitted
account reads and writes across keyed wizard remounts, rechecking session ownership when
IndexedDB admits the transaction and after asynchronous waits; failed template reads never
masquerade as an empty collection.

## Ordinary wallet

Public SDK APIs own selection, construction, signing, persistence, settlement and
resumption. Arket retains HD derivation, user consent, marketplace/input exclusions
and display. Ordinary Ark/Lightning payments, renewal, swept recovery, boarding and
cooperative withdrawal have no Arket coordinator lease, mandatory public-relay
readback, account-audit or complete-exit prerequisite. One wallet serves every flow.
Arket configures explicit Bitcoin synchronization so SDK startup neither imports
old Bitcoin rows nor waits for the explorer. Ark submissions keep checkpoint
signatures for the separate finalize request so the provider cannot finalize at
the first disclosure.

- **Ark Send.** Calls `Wallet.send` directly with `maxChangeFee: 0`, checking known
  exclusions before selection and exact inputs at dispatch. SDK finalization and
  independent exact-recipient output observation are distinct: confirmation shares one
  read outside the financial queue, woken by owned SDK events or reconnect, with one
  coalesced follow-up for hints during a read. Failure retains the operation ID and never
  initiates a replacement.
- **Lightning.** The worker uses one SDK swap client and its durable RFQ repository for quotes, approved payments and recovery.
- **Maintenance and Bitcoin L1 (`VtxoManager` and `Ramps`).** Online renewal, swept
  recovery and Bitcoin conversion use `VtxoManager`. The batch adapter requires a durable
  SDK intent before registration and durable round/forfeit data before disclosure;
  automatic maintenance is zero-fee only. Paid Bitcoin → Ark conversion (`Ramps.onboard`)
  and cooperative Ark → Bitcoin withdrawal (`Ramps.offboard`/`offboardExact`) capture an
  unsigned SDK plan at `settle` for review, then rebuild and compare the exact inputs
  (set-equivalent order), destination, gross/net, fee and change at confirmation. Publish
  the returned withdrawal intent ID before observing Bitcoin output and Ark input
  retirement; SDK completion is distinct from broadcast and Bitcoin confirmation.

Release busy state and wake deferred work when an SDK effect ends; a failed display
refresh never turns durable success into uncertain dispatch. A proven pre-transport abort
may close only that current invocation after durable cleanup; lost replies or failed
cleanup retain records and exclusions.

## Discovery, restore and exclusions

BIP39/SDK HD derivation separates account, recovery, coordination and per-trade
persona/chat/escrow keys (`web/src/wallet/keys.ts`). New-wallet creation generates its
phrase in worker memory before password entry; only a successful encrypted vault commit
opens the session, while failed protection retains the same phrase for retry. Settings
logout first terminates the worker, then removes only the current encrypted sign-in under
the same account lock after phrase-backup confirmation, preserving SDK/payment/trade
recovery records, exclusions, device identity and backup routes. Marketplace payout
locators retain the SDK-allocated default/delegate contract type, descriptor and
parameters so fresh recovery reinstalls that exact owned script independently of
delegate-service availability.

Seed restore watches the ordinary executor contracts shared by Arket and Arkade Money.
The SDK scans ordinary and executor addresses together, including rotated receive keys.
Discovery grants no renewal permission. A vault marker records a successful scan for
the configured provider. Authenticated reservation restoration proceeds independently.

Restore choices at vault installation:

- **Restore Arket account.** Authenticate original coordinator/backup history and restore
  reservations before conflicting spending. Bounded coordinator archive pages stage and
  validate complete operations atomically; relay imports retain known records and
  exclusions, while only completed coordinator catch-up clears fresh-account admission.
  Observed funds and navigation render immediately while admission runs; Send allows
  entering destination and amount while keeping approval gated until admission succeeds.
- **Import ordinary wallet.** Explicit acknowledgement excludes marketplace recovery and
  accepts potentially missing old reservations. Persist the mode atomically at installation;
  it never replaces an installed vault or clears known records.

### Empty accounts and recovery status

Use the authenticated coordinator archive/receipt path to establish a complete account
view, including a legitimate zero-entry account. Archive pages bind account, network,
original authority, retained head and completion; the final SQL snapshot checks coverage of
accepted commands, pending contributions and writer phases across the existing tables
without materializing encrypted payload copies. This shares the same coordinator-retention
assumption as nonempty restoration and never claims independent proof that a coordinator
database was never lost or rolled back.

Backups report their actual check and record scope: after authenticated zero-history
admission, report that no trade records need backing up yet. Backup verification does not
certify marketplace admission, and a pending admission retry stays with the admission
owner rather than repeating a completed archive audit.

Shared exclusions (`web/src/wallet/input-exclusions.ts`) merge marketplace reservations,
native SDK intents, unresolved swap attempts and known retained inputs, rechecked at
dispatch in both trade and maintenance directions. Unknown bindings conservatively fence
effects; known bindings reserve only those exact inputs. Trade funding saves its exact
inputs in the market journal before disclosure; resuming a trade never sets or clears an
ordinary-payment marker.

Offline renewal uses the executor on Mainnet and Mutinynet. Arket registers its
ordinary receive contract with Arkade Money's 30-minute renewal window and 1,000-sat
fee cap per renewal. Pausing offline renewal stops new registrations. Existing watches
keep their original terms.
Trade escrow uses separate permissions for its current outpoints.

## Marketplace execution

New trades use the existing journal and coordinator, with writer authority scoped to the
trade, generation, operation and overlapping inputs (`web/src/wallet/writer.ts`,
`server/internal/store/writer.go`, `server/internal/httpapi/writer_execution.go`).

1. Bind exact consent and selected inputs/outputs to network/coordinator, trade generation,
   participant authority and fees, saving exact request and signature bytes locally before
   any effect.
2. Include essential client-encrypted recovery in the coordinator command. Commit
   ciphertext, digest, phase identity and conflict reservation atomically before forwarding
   a provider mutation or releasing signing shares.
3. Advance from independent Ark observation. Exact saved replies/receipts resume
   interruptions; an attempted effect without authoritative outcome remains uncertain.
   Writer reconciliation binds SDK-parked sub-dust change to the exact transaction ID while
   requiring the indexer to match every spendable Taproot output.

Financial approval diagrams (`web/src/trade/signing.ts`, `web/src/ui/SigningFlow.tsx`) are
read-only projections of existing reviews (`fundingTargets` and `payoutAmounts`), adding
no provider read, preparation or spending owner.

### Publish and accept latency

Publish and accept wait only for connection, reservation admission, exact terms and the
action's own funding checks. They can proceed while unrelated SDK/delegate discovery, historical
receipt observation, backup replication or exit collection is pending. Claiming a trade writer reuses
the
fresh status/fence already read while SQL validates that fence atomically.

In `tradeCommands.sendReceipt`, a newly prepared in-memory service attempt is retained
through its durable save and sent directly without a historical-reply query; attempts
loaded after interruption still perform receipt/reply recovery. Within `FinancialJournal`,
`phase` supplies the exact authenticated payload already read for the current operation
(bound to account, entity, event/digest and session), while mutable dispatch, service
attempt, replica metadata and reservations are read or merged at their atomic boundaries.

Review preparation belongs to the current worker/trade session and the single selected
offer or draft: terms/confirmation review coalesces one SDK descriptor allocation in the
worker session and reuses it on confirm without publishing a participant, consuming
standing, signing a financial approval or reserving inputs. The worker trade owner
continues match-to-funding with the original reviewed terms and feeds authenticated
progress directly into the market projection without a redundant display read.

### Traders take turns online

Each trader comes online for their own decisions and signatures; their saved approval
remains usable when they leave:

| Stage | Required participation |
| --- | --- |
| Publish and accept | Maker publishes their bond, then can leave. Taker accepts exact terms and funds while maker is absent. |
| Finish funding | Maker returns to pair the publication bond. Seller-maker explicitly funds principal; seller-taker keeps the combined deposit/principal flow. No simultaneous presence check. |
| Authorize payout | After verified funding/pairing, buyer saves the exact payout authorization through the existing journal and command owner; seller need not be online. |
| Chat and payment report | Store messages and signed reports for later catch-up. Only the sender must be present. Fiat instructions still require authenticated readiness. |
| Release | Seller confirms actual fiat receipt and executes the already-authorized payout with buyer absent. Exact recovery preparation must be durable before finalization. |
| Cooperative refund | Both consent to exact returns, in separate sessions if needed; the executor then finishes without a live peer recovery acknowledgement. |
| Early cancellation and Ark ruling | Preserve the existing unilateral return and permitted-trader-plus-arbiter policies. Each independent return can finish separately; no new signature from an absent non-executor. |

- `PayoutPreparation` and the recipient's encrypted `submit` phase retain the exact
  provider response and checkpoints without requiring full ancestry; `preparePeerPayout`
  and `FinancialJournal.finalRecord` rebuild the final phase without signing or submission.
- Commit immutable verified preparation through the signed `prepared` command and SQL
  owner (one in trade details, or one per independent early-return leg), binding operation,
  trade/generation, network/service, authorized inputs, outputs, fees and recipient. The
  executor verifies that receipt against its saved finalize phase before dispatch.
- On unlock, reconnect and fresh restore, recover membership and the original recipient
  authorization, verify the `prepared` material and save the recipient phase in their
  encrypted journal. This also applies to terminal trades and older memberships outside recent pages.
  For those memberships, read the generation and recipient operation locators from bounded
  authenticated summaries before requesting full details. Normal release requires the original
  encrypted buyer authorization; refund, ruling and early-return recipients can import the
  exact signed consent into a non-executable recipient record.
- **Accepted tradeoff:** temporary dependence on coordinator retention and availability for
  preparation that an absent recipient has not yet imported or replicated. The coordinator
  cannot alter the signed payout or spend alone, but losing its only copy before recipient
  import can lose required recovery material.

Encrypted Nostr hints wake authenticated SQL cursor reads (`changes`). Private chat has
its own exact outbox and bounded catch-up: the composer clears after the local command
save commits, tracks the exact signed ID and resumes pending sends across trade switches
through the command receipt owner.

## Combined coordinator/arbitrator over Nostr

One configured service and PostgreSQL authority serve all market roles (`web/src/service.ts`,
`server/internal/httpapi/channel.go`, `server/internal/httpapi/channel_transport.go`).
`/service.json` pins network, service public key and one to three relays. Go uses pinned
`fiatjaf.com/nostr` and TypeScript uses pinned `nostr-tools` (NIP-44/NIP-59). Generated
schemas and `api/signing.md` own exact wire and signing shapes. Static assets, bootstrap,
`/__dev/trade-lab` and operational health remain HTTP; application `/api/*` routes and
market SSE are absent.

Requests bind protocol, network, service, UUID, operation, exact payload digest, reply key
and two-minute expiry; replies bind the canonical request digest (including payload digest,
reply key, expiry and session-token hash). Observer challenge proofs bind the reply key,
and persona grants (`authorize`) share the worker/channel owner across display and
financial callers: token replacement invalidates grants before private reads and permits
one reauthorized private-read retry, while mutations retain receipt-first recovery. The
transport coalesces identical authenticated in-flight requests across relays and retains
completed responses with stable chunk identity, count and expiry across retries.

Multipart envelopes use bounded 16,000-character ASCII base64 chunks (`kind 58724` rumors
inside NIP-59 seals/gift wraps) and reserve completion capacity before admission:
application events are capped at 128 KiB, messages at 12 MiB encoded, Go business payloads
at 8 MiB, partial assembly at 64 MiB across at most 64 groups, Go execution at four effect
jobs and four control/read jobs, and retained responses at 64 MiB across 4,096 identities
(reserving 12 MiB per executing request until completion). The browser bounds pending
requests to 16/64 MiB of event bytes and outstanding frames to 16 per route plus 64 MiB.
Completed business work releases its execution slot independently of slower publication
routes; each connected Go route retains at most eight publications and 64 MiB of encoded
result references. Funding observation bounds its batched indexer read to five seconds (or
the shorter caller deadline).

`web/src/wallet/client.ts` coalesces offline/hidden and focus/online transitions into one
deferred wake for the unlocked worker. For pending work at resume or the request deadline,
`relayHints` coalesces one on-demand zero-match query per established connection: a real
`EOSE` within six seconds confirms a responsive socket, while silence closes only that
socket. Relay failure deadlines sample 0–20% positive jitter once per route failure
window, capped at 60 seconds. The worker session owns a public relay pool for coordinator traffic. Wallet backups authenticate on a dedicated pool; trade recipients keep separate NIP-42 connections.

Trade updates use the authenticated `changes` operation: public listing hints carry
listing data only, while private rows project committed action, state, sequence, time and
roles through the event's original audience and current persona grants, with device-local
encrypted read-through sequences (`tradeUpdateRead` in `web/src/wallet/storage.ts`).

### Relay runtime and replaceable service wrappers

The production relay is stock `strfry`, pinned with its source/submodule commits,
compiler/library packages and static-library sources in `relay/strfry.json` and verified
or built on the artifact disk by `scripts/prepare-strfry.mjs`. `server/cmd/relay-policy`
accepts signed kind-`78` backups with owner-authenticated reads under the supplied configuration and accepts kind-`1059` envelopes; SQL owns market receipts.

The service retry contract separates three identities:

| Layer | Ownership and lifetime |
| --- | --- |
| Business command | Existing signed command ID, content, consent and SQL receipt; unchanged by retry. |
| Authenticated attempt | Service/session/reply key, request ID/digest, expiry and signed chunk seals; fixed while valid. |
| Outer delivery | Disposable kind-1059 wrappers with fresh ephemeral keys/event IDs on genuine retry; no new authority. |

`web/src/service.ts` protects signed seals with NIP-44 under the memory-only channel key
before committing one durable attempt and original route; genuine retries create fresh
outer wrappers while preserving inner IDs and digests. Reply `e` tags contain
`SHA-256(request ID)` and `x` tags contain `SHA-256(request ID + ':' + chunk index)` so
recovery discovers one stored chunk and requests missing positions in batches of at most
32 one-result filters without crowding a 1,024-result history page.

`relay/strfry.conf` permits public gift-wrap retrieval, 128-KiB normalized events,
256-KiB WebSocket payloads, 1,024-result filters and a 32-MiB outbound cap with
synchronous LMDB commits and no automatic purge of regular recovery records. Each route carries coordinator
gift wraps and encrypted recovery records. The coordinator keeps its identity and SQL
receipts across relay failures. Third-party relays can observe encrypted envelopes and
routing metadata, and they control their own acceptance and retention. Wallet settings
edit only recovery locations. The pinned `fiatjaf.com/nostr` patch
fixes Go client close and history delivery.

## Trade authorization and money

Use integer sats and fiat minor units with canonical decimal wire values. New offers use
`arket-market-v4`: currency-denominated inclusive ranges whose publication estimate and
accepted trade stay within the 22,000–5,000,000-sat Mutinynet boundary (the lower bound keeps the coordinator fee output above dust). The shared catalog
(`server/internal/market/catalog.json`) contains RoboSats' 80 currency codes and 63 named
payment methods with speed classes and local assets. Public Yadio BTC rates
arrive through the coordinator, signed with its authority (`arket.rate.v1`).

Currency amounts stay fixed while an offer is open. The maker chooses a signed
`premiumBps` price adjustment, default zero, from `-9999` to `99900` basis points
(`-99.99%` to `+999%`; the offer wizard picker exposes `-10%` to `+50%` in `0.5%` steps).
Positive always means a higher Bitcoin price for both roles. Convert with
`base rate × (10000 + premiumBps) / 10000`, rounding resulting sats upward. The taker
reviews and accepts a fresh signed rate (at most 15 minutes old), exact currency amount,
sats, fees and inputs. The maker's 5% maximum-based bond fixes in sats at publication;
the taker's 5% bond uses accepted sats. Normal maker/taker trading fees are 50/100 basis
points (`0.5%`/`1%`) of the accepted principal, deducted from each bond on completion. The
coordinator's share is one payout output, so the minimum trade is 22,000 sats on the offer
floor and the accepted amount, in the wallet and the coordinator: below it that output would
fall under the 330-sat dust limit and the provider refuses the whole settlement
(`TestCoordinatorFeeOutputNeverFallsBelowDust`). Before funding a take, both the
wallet and coordinator also apply that floor to the final settlement outputs
calculated from the fixed maker bond and the fees at the accepted rate.

`draft → listed → matched → funded → payment_sent → releasing → completed`

| Action | Current authorized outcome |
| --- | --- |
| Unmatched offer withdrawal | Full maker bond, no fee; atomically excludes matching |
| Unilateral cancellation before payment readiness | Confirmed cancelling-party deposit forfeited: coordinator gets `floor(deposit / 2)`, peer gets the remainder; own principal returns intact. Peer returns their own contributions independently, without consenting to cancellation. No trading fee. |
| Cooperative full/partial cancellation | Both consent to exact returns of observed locks; no fees/penalties; reconcile pending funding first |
| Decline/retract pending cancellation | Revision-checked restoration of prior state/approval; retain chat/drafts |
| Fully funded dispute | Arbiter divides principal plus both bonds among buyer, seller and their arbitration fee; any fee percentage up to 100% is permitted under the policy disclosed before funding. No separate trade fee. |

Early cancellation uses `cancel_early` and `return_cancelled` (`server/internal/market/early_cancel.go`)
through the signed-command/SQL receipt owner while `matched` before payment readiness,
with no accepted payout or pending funding/pairing and with the cancelling actor's
observed deposit confirmed. `earlyCancellation` retains the signed opening and one
independent return per participant using their existing participant+arbiter leaf. An
observed independent return ends that participant's display and standing obligation (and
compares exact checkpoint inputs so disjoint recipient work never blocks it) while the
shared trade stays `refunding` until all contributors' returns are observed.
Command and batch commits use the same independent return rule. An authenticated
standing window check can reconcile an outstanding outcome from a previously
recorded batch observation without executing another return.

### Dispute allocation, approval and activity

Ordinary Ark arbitration is enabled for eligible escrows. The coordinator operator can
offer a unilateral exit for a specific unsettled ruling on either network. The trader
chooses the payout route. The allocation editor has separate percentage rows for `principal`, `maker_bond`
and `taker_bond`, each totaling 10,000 basis points across buyer, seller and arbiter.
Calculate exact sats per contribution using largest remainders with buyer/seller/arbiter
tie order, then sum each recipient's amounts (the arbiter sum is the entire arbitration
fee; omit zero outputs and enforce the 330-sat dust minimum on final aggregated outputs).

A ruling may permit `buyer`, `seller` or `either` trader to approve. The first valid
`accept_ruling` commits its selected executor and role-specific spending bundle under the
trade-row lock (`arket.ruling-selection.v1`) before any participant signature or provider
effect. Bitcoin preparation binds `bitcoinSelection: true` in `accept_ruling` and checks the operator authorization against the current ruling ID.

Opening a dispute also signs a zero-fee `DisputeRefresh` (`register` intent proof and
`SIGHASH_ALL | SIGHASH_ANYONECANPAY` partial forfeit PSBTs) over the three paired escrow
outputs into the same 2-of-3 scripts and amounts, naming the arbiter as batch cosigner
(`server/internal/market/dispute.go`, `server/internal/httpapi/arbiter.go`). This allows
`dispute` admission after VTXO expiry if all three outputs remain unspent. Signing a
ruling requires all three current outputs to cover another 48 hours; reviewing an expiring
dispute starts the authorized zero-fee batch while keeping the case open for evidence,
retaining the registration ID and replacement outpoints in a durable SQL receipt and
waiting for active batches during planned shutdown. Saving a returned registration ID
has at least 30 seconds of its own, even when the three-minute batch deadline expires.
Allow four minutes for the coordinator to stop gracefully when configuring a service
manager. Before the signing checkpoint,
a restarted coordinator can rejoin a saved registration when the provider announces
it on the new stream. Stock Arkade requeues unconfirmed intents and can reject
another registration for those inputs. If the provider accepts confirmation and
then times out waiting for nonces, the round fails and the coordinator can remain
pending without a new announcement. After the signing checkpoint the coordinator
observes the exact batch. Another renewal requires one participant's exact authorization over the current three inputs. A ruling
awaiting trader approval can be reissued after renewal with the original
allocation, permitted executors and evidence. Accepted payout recovery keeps
its exact operation.

Under the serialized `dispute` transition, chat freezes and closes. Each participant may
submit one encrypted statement (`arket.dispute-evidence.v3`) with either the entire frozen
conversation (including plaintext salt openings for `arket.chat-opening.v1` commitments,
without disclosing the shared conversation key) or no chat. Chat admission caps the signed
conversation at 512 KiB under the trade-row lock; evidence parts total at most 1.5 MiB
within the 2 MiB command limit.

Home and Activity trade entries are read projections of SDK/journal observations and
authenticated trade context (`web/src/trade/activity.ts`). Account recovery selects at
most ten recent full trade rows in one SQL snapshot bounded to 4 MiB. If a zero-award
trader was offline, one session-owned SDK bulk script query reconciles missing outcomes
and updates verified transaction IDs atomically as display metadata on the recovery record
with per-binding backoff.

An accepted Ark ruling can renew expired escrow when its exact payout has no
writer operation or payout preparation. The selected trader authorizes renewal.
The coordinator fences the original payout under the same operation and input
locks used for dispatch before any batch effect. Once the renewal is accepted, a
revised expiry estimate cannot cancel it. Batch registration still requires the
exact unspent contributions and the authorized zero fee. Observed renewal preserves the
three scripts and values, the original signed award and the selected executor.
The replacement payout binds the renewed outpoints and requires fresh exact
consent from that executor. A payout with unresolved dispatch stays pending.

The trade model distinguishes a renewal prompt, automatic renewal and executor
eligibility. The trade room controls timing. The worker still checks live locks,
consent and fees before signing.

When an exact escrow renewal requires a fee, a permitted trader can review a
paid batch. The trader approves one separate wallet input, the exact fee, and
change back to that input's wallet script. The batch preserves all three
escrow contributions. The encrypted command retains the sponsor before
disclosure, and the coordinator reserves the input under the same advisory
lock used for marketplace dispatch. A durable refusal before registration
releases the fee input. A started registration keeps its original inputs
reserved until the provider outcome is reconciled. For a missing registration
reply, the arbiter review shows the original Ark intent proof transaction ID
for out-of-band provider reconciliation. Automatic free renewals
use the existing fee check and batch receipt.

Opening a unilateral exit never starts a renewal. Under the trade row lock,
`exitRenewalReady` checks whether the signed approval covers the current locks.
An unused free approval allows the invitation. An unresolved paid approval or
a pending or stopped registration blocks it. For a retained approval covering
replaced locks, the signed replacement proof and the completed receipt for that
approval must agree on the commitment and replacement transaction. A stale
review can retry the same invitation after refreshing the trade.

The wallet builds one fee plan for the payout and its unconfirmed ancestors
in `web/src/wallet/bitcoin-exit-funding.ts`. Each shared parent appears once.
The first payment funds the chain through change from each signed fee child.
On restore, the wallet checks each saved child against its original parent,
escrow outpoint, recovery package, fee rate and budget before reusing its change.
Status observations last only for one review. Execution checks live spendability.

### Offer availability and management

Availability uses the trade state (`listed <-> paused`, and `listed` or `paused -> withdrawing -> withdrawn`):
only the maker may pause or resume an unmatched offer through signed `pause`/`resume`
commands (`server/internal/market/command.go`). Pause performs no Ark, writer, balance,
Bitcoin or backup work; resume freshly observes the original maker bond before committing
`listed`. Definitive refusals, including a refused draft discard, retire the pending
attempt. An explicit retry refreshes its transport envelope
and commits `pending` status before dispatch so `pendingCommands` and reload projections
track it.

An offer signs one to eight unique catalog `paymentMethods` (inspired by
[Bisq's catalog](https://github.com/bisq-network/bisq/blob/master/core/src/main/java/bisq/core/payment/payload/PaymentMethod.java))
and a public duration (`publicDuration`) of 3 to 24 hours. The taker selects and
signs one offered rail. SQL stamps `draftExpiresAt` (30 minutes for unfunded drafts, or
removed earlier by `discard`) and `publicUntil` at first publication. Public expiry stops
listing, matching and resuming (including while paused) without unlocking the bond; the
maker closes an expired offer through the normal withdrawal.

### Wallet-funded Ark escrow

The wallet derives each trader's escrow key from the trade ID and funding generation.
The script specifies the spending quorum and delay. Consent and coordinator observation
bind the trade and its exact contributions, including outpoints and amounts. Paired
deposits and principal can share a script, so spending authorization must use the exact
retained inputs and signed terms.

Bitcoin onboarding/offboarding and supported Lightning swaps belong to the main Wallet;
the marketplace funds and settles trades in Ark from that wallet. Publication locks the
maximum-based maker bond after mandatory standing admission. A buyer-taker funds the
selected-amount bond; a seller-taker funds the bond and principal as separate outputs in
one transaction while the maker may be offline. Take admission saves the signed Match
command and recovery reference in PostgreSQL before the wallet funds. Funding finalization
wakes a coordinator worker. The worker also retries on a timer and resumes after restart,
so the taker can disconnect once funding completes. The coordinator observes the exact
contribution and commits one winner under the offer lock (`arket.take-observation.v1`),
while losing takes recover their full contribution independently (`takeReturnTemplate`).
The same lock permits the signed return when the exact observed contribution can
still be returned but its lifetime can no longer cover a match. Offers without signed
funding terms cannot accept a new match. Their signed records, accepted command
receipts and input exclusions remain available for recovery.

A buyer-maker's signed offer (`autoPairBuyer: true` in `directFunding`) authorizes the
wallet to pair the publication bond at the same value into the winning trade's 2-of-3
escrow (`pair_bond`) when it next unlocks and verifies the match. A seller-maker reviews
the accepted trade and explicitly approves the bond pairing and exact sale principal
together (`Secure trade`), observing the paired bond before funding principal. Fiat
instructions require verified pairing, all three contributions and the buyer's payout
authorization.

#### Funding deadline and returns

The coordinator includes maker funding-window choices and defaults in the existing wallet-network configuration. The offer wizard and worker use that policy for new drafts, and draft admission checks the selected duration. An offer containing an instant rail allows a 2, 2.5 or 3 hour funding window (default 2.5). Other offers allow 2–8 whole hours (default 3). Matching fixes `fundingDeadline = matchedAt + fundingWindow`. Both peers can read chat immediately. The seller can write once the coordinator observes the principal. The separate payment clock starts at verified escrow readiness.

An unpaired maker deposit has a third spending path requiring the arbitrator and Ark operator after `latestMatchAt + fundingWindow`. The maker signs the latest allowed match time before funding. Publication and resume respect that bound. A taker’s signed timeout claim races pairing under the trade lock. A successful claim reserves the original publication outpoint and commits the exact penalty transaction alongside the independent taker return. The background worker can recover an operator reply by the exact transaction ID and saves the verified final checkpoint before dispatch. Both legs must be observed before the trade becomes refunded.

If pairing was admitted before the cutoff but the paired output is still absent after
the funding deadline, the taker's existing completion request can finish the retained
bond spend. The coordinator looks up the exact pending Ark transaction, or submits
the retained transaction with checkpoint signatures withheld. It verifies the operator
reply before finalizing with the retained signatures. A later exact output observation
records pairing. For a seller-maker who never funds principal, the taker can then
claim seller default. This recovery runs only on the taker's request.

The maker risks the posted deposit at the full fiat amount. On a partial fill, the penalty is the posted deposit scaled by the accepted fraction of the maximum fiat amount, rounded down. The split requires at least 660 sats of penalty and 330 sats of maker change. The platform receives half rounded down, the taker receives the remainder, and the maker receives unused collateral. Voluntary maker cancellation uses the same penalty. A paired seller default applies the same allocation using the existing paired script.

### Payment and confirmation window

Both traders sign the full list of payment options and their durations. The taker selects one option. The coordinator configures defaults and ranges through `ARKET_PAYMENT_POLICY_FILE`. Regular SEPA has a 48-hour minimum measured in elapsed time. SWIFT uses a configured route for the selected currency. Set `ARKET_SWIFT_PROFILES` to a JSON array with `currency`, a public `route` label, and `hours` from 24 to 168, with one profile per currency.

Publication and take checks budget for the funding time, the applicable
maximum chat window and 102 hours of escrow reserve by default. An operator
can raise the reserve for new offers with `ARKET_ESCROW_RESERVE_HOURS`. The maker also budgets
for the public listing. At payment readiness the coordinator independently
observes all three outputs and records their earliest expiry. The wallet evaluates eligible inputs and reviewable timing changes in
`web/src/wallet/contribution-coverage.ts` before funding and again with fresh inputs
and time after renewal. If ordinary wallet funds are short on lifetime, automatic maintenance can refresh eligible
inputs at zero cost during the approved funding action. Readiness requires
enough observed lifetime to reach the resolved deadline plus the reserve.

The verified buyer payout starts the clock. Its `arket.timing.v2` proof
binds the selected method, readiness, deadline and optional send-by hint. The
row lock rejects new chat writes when the deadline arrives. Payment reporting,
release and dispute review can continue. The coordinator flags unresolved
trades and shares the alert privately. Renewal during a dispute keeps using
the existing scoped authorization. During the normal bank wait the original
payout stays usable with the buyer offline.

### Standing passes

Standing concurrency uses a temporary `standing_window` (`server/internal/market/standing_window.go`,
`server/internal/store/standing_window.go`, `web/src/wallet/standing-window.ts`). One
window shares an account's admitted standing (`New` or blind-signed RFC 9474 RSABSSA pass)
across overlapping trades without an account-wide identifier or parallel passes: verified
completion increments once (capped at 10), forfeiture resets to zero and neutral outcomes
preserve the count. When no admitted participation remains outstanding, the window closes
atomically with the replacement blind-pass receipt.

The outbox retries failed claims until the wallet saves the exact closing request.
The standing window then owns a limit of five automatic retries for that request
in a wallet session. The worker schedules the timers. Refreshing the displayed
tier never resets the limit. Explicit retry or reopening can resume the saved claim.

**Accepted tradeoff:** the coordinator can link trades admitted to the same temporary
window while that window remains open; other traders see only the standing tier and
distinct trade personas.

### Sufficient confirmation and background progress

| Evidence | Permitted progress |
| --- | --- |
| Exact signed coordinator command/storage receipt, through any configured service relay | Continue that accepted command's next step, subject to its existing financial checks. Other service routes and backup replicas do not gate it. |
| Verified complete copy of a specific encrypted record on one backup relay | Record that replica's success immediately and continue copying to the others. This proves neither command acceptance nor completeness of the account's history. |
| Relay ACK for a request or one chunk | Delivery progress only. No match, spending authority, complete-backup label or settlement claim. |
| Exact provider/indexer outcome | Advance funding/settlement according to the existing operation policy. |

`RecoveryReplicas.replicate` (`web/src/wallet/recovery.ts`) reports each complete verified
`arket.recovery.v2` (kind `78`) bundle to `RecoveryOutbox` (`web/src/wallet/recovery-outbox.ts`),
and `retainRecoveryReplica` (`web/src/wallet/recovery-store.ts`) atomically merges that
route's metadata before slower routes finish. After a background acknowledgement timeout,
the next retry checks the original event IDs on that relay first, committing a complete
readback or resending only missing parts. The outbox projects copying, pending backoff,
completed queue, empty and unknown status from native counts and the four-record pending
page without payload scans or polling.

New accounts use the coordinator deployment routes as their recovery defaults when at
least two are configured. Existing saved locations prevail until verified replacement.

`ExitCollector` (`web/src/wallet/exit-collector.ts`) gathers and authenticates signed exit
graphs in bounded batches. Actual Bitcoin recovery (`web/src/wallet/bitcoin-recovery.ts`,
`web/src/wallet/boarding-recovery.ts`) enforces strict backup barriers, ancestry/script VM
verification, maturity and fee consent:

| Recovery material | What it permits |
| --- | --- |
| Ordinary owned output | Verified signed ancestors and owned CSV sweep after maturity/spend/fee checks |
| Boarding input | Known/discovered exact input and HD locator; cancelled batch evidence where required; explicit signed CSV recovery |
| Escrow still locked | Unroll signed ancestors preserving the original contract; no automatic principal refund |
| Conditional Lightning | Exact saved claim/refund or combined-fragment package, with secret/deadline and all CSV checks |
| Unpublished root | Publish only complete authorized signed material; missing signatures block execution |

### Bitcoin dispute packages, swept-escrow limit and Nostr delivery

- **Bitcoin dispute packages.** The operator can inspect a
  current-policy `arket.bitcoin-dispute.v1` package and deliver an authenticated,
  recipient-encrypted `BitcoinDisputeDelivery` (`arket.bitcoin-dispute-delivery.v1`) by
  file or relay (`web/src/wallet/bitcoin-dispute.ts`). The shared Go `txscript` verifier
  (`server/internal/bitcoin`, compiled to WASM via TinyGo for the worker) checks every
  graph, transaction and fee child. The operator opens recovery per ruling on either network.
  `-isolated-bitcoin-disputes` selects isolated relay routes for a dedicated loopback
  Mutinynet acceptance runtime (`server/internal/httpapi/bitcoin.go`). Moreover, the
  provider's checkpoint reclaim branch has its own CSV clock once its source confirms,
  which VTXO expiry and the marketplace payment window do not extend.
  Explicit package observation also reads the verified ancestor inputs through
  the configured Bitcoin reader when the payout is absent. It reports a confirmed
  conflict only after checking the spender's transaction ID and exact prevout.
- **Swept-escrow recovery (closed investigation, external limitation).** Pinned
  `Wallet.settle` can register swept multi-party escrows with trader+arbiter signatures,
  but after a lost registration reply the public SDK API cannot resolve the provider's
  intent UUID from the saved proof or resume the random MuSig signing session. Fresh
  restore therefore keeps those inputs excluded without retry, replacement or unlocking.
- **Nostr dispute-package delivery.** `web/src/wallet/operator-delivery.ts` and
  `web/src/wallet/relay-delivery.ts` wrap bounded delivery parts with NIP-59 (`kind 58724`
  rumors, pinned-arbiter `kind 13` seals and `kind 1059` outer wraps per
  [NIP-59](https://github.com/nostr-protocol/nips/blob/master/59.md) and
  [NIP-44](https://github.com/nostr-protocol/nips/blob/master/44.md)), committing the
  complete encrypted bundle and original route before publication. The unlocked recipient's
  delivery owner (`web/src/wallet/dispute-deliveries.ts`) subscribes using per-trade chat
  keys and reserves a group's completion capacity on its first chunk within an
  assembly budget of 2 MiB minus 1 KiB. `RecoveryReplicas` uses separate connections and
  filters per trade when NIP-42 AUTH is required and tracks per-relay cursor progress
  independently of cross-relay event dedup. File and relay imports share canonical admission
  and storage.
  Missing context and storage failures keep a complete group pending. A definitive
  verification failure or package conflict releases its assembly. Local admission checks
  session ownership before the write transaction and again after reading the canonical slot.

## Responsiveness and performance

Read-only observation and history never occupy the financial queue.
`web/src/trade/market-reads.ts` coalesces in-flight reads, checks room revisions and notification event sequences independently, and merges complete
authenticated action replies directly into the projection; `web/src/wallet/trade-follow-up.ts`
tracks recovery-context and standing completion separately in a 256-trade finished
progress ring (never evicting unfinished work) and reuses the outbox retry timer so busy
publication drains cannot restart failed preparation before its backoff expires. Pure
presentation helpers in `web/src/trade/view.ts` and `web/src/trade/lifecycle.ts` own
shared room decisions, and `scripts/check-boundaries.mjs` enforces module import boundaries
using the TypeScript compiler's module resolver.

Home and Activity share one mounted `WalletActivity` reader (`web/src/wallet/WalletActivity.tsx`)
and its retained pages: Home uses the reader for its observed-payment confirmation splash
without rendering an activity list (displaying up to five trades in progress from the
market observer), while Activity renders the history and payment rows. Withdrawal display
(`web/src/wallet/withdrawal.ts`) decodes each unchanged intent proof once and persists
verified chain observations atomically as metadata in the native intent repository without
overwriting SDK lifecycle fields.

The optional `?diagnostics=1` recorder (`web/src/diagnostics/client.tsx`,
`web/src/diagnostics/recorder.ts`, `web/src/diagnostics/worker.ts`) captures bounded
metadata counters and windows in memory with zero diagnostic storage transactions.

## Packaging and references

`scripts/package.sh` builds a relocatable bundle containing the normal UI, coordinator
binary (`bin/arket`), verifier assets and notices. The relay and PostgreSQL run
as separate prerequisites. Keys, accounts and databases stay outside the bundle. Entry HTML and the unhashed verifier revalidate; hashed
assets are immutable across deployments and served with precompressed Brotli/gzip sidecars
(`scripts/compress-web.mjs`).
