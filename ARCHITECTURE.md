# Architecture

The [deployment profile](docs/mainnet-readiness.md#two-deployments) determines the Bitcoin
network, coordinator identity and provider policy. The default build targets Mutinynet.
The wallet and optional Amber dashboard have [separate loopback HTTP listeners](docs/setup.md#ports-and-frontend-tools)
and independent origins. A [reverse proxy](docs/setup.md#dashboard-and-https) handles
public HTTPS and preserves `Host`. Bootstrap and relay proxy requests must match the
configured origin or request host. Mainnet pins the public wallet origin. The dashboard
uses secure session cookies. Marketplace calls use authenticated Nostr envelopes.
Changing origin does not move a browser vault. The same signing, fee consent and
recovery rules apply during development and testing.

For a guided explanation of component responsibilities, escrow signatures and Nostr
authority, start with [How Arket works](docs/README.md). This file remains the policy reference.

### Installed client

The Tauri shells for desktop and Android and the SwiftUI iPhone shell bundle the
same worker and wallet UI. Trade Lab is excluded. A build-trusted descriptor
pins the network, coordinator identity and relay routes. Mainnet and Mutinynet
have separate application IDs and data. Each installed WebView has its own
profile. Android uses `https://tauri.localhost` and excludes app data from OS
backup and device transfer. Use authenticated restore to move between profiles.

Build the web app, Linux and Android from the same source snapshot for each
coordinated release. Keep wallet and marketplace behavior aligned and point all
three at the same network and coordinator, with the same public service key and
fee descriptor. Relay URLs can differ by platform. The private local bundle helper
pairs installed apps with the unpinned Mutinynet development server only.
The coordinated build requires both installed route options and a non-loopback
WSS address for Android Direct. Standalone qualification builds may use a single route.
Check Android Direct reachability from the device before distributing the APK.

The shell alone owns the installation's connection choice. It is asked on first run
and again after every logout, which clears the saved choice, closes the wallet
(keeping Arti's process-wide rule on Android) and opens nothing until the choice
is made. On Linux the shell
starts an app-owned SOCKS listener using the packaged Arti executable before opening the wallet WebView in Tor
mode, with no automatic Direct fallback. The Linux menu opens connection settings in the wallet window so route changes and
Tor reset can use its current worker. Deliberate changes refuse while wallet effects
are active, then lock and remove both saved-session halves before restarting or
closing. Ordinary process exit and eviction do not take this path; exact pending
operations are retained. The Tor worker opens
its existing coordinator channel in the background after that choice, while local
unlock stays independent. Its SOCKS-to-WebSocket opening attempt is bounded at 30
seconds; the live `EOSE` budget, 20-second service request deadline and exact financial
recovery are unchanged. Live wallet configuration and coordinator reads wait for the
first `EOSE`. A relay `EOSE` is transport readiness, not authentication or recovery.

A web release pins one HTTPS origin and optionally one HTTP v3 onion origin
to the same network, coordinator and service key. Each loads its own
`/service.json`. An `onionRelays[i]` address reaches the same store as
`relays[i]`. On the onion page the first N stores use their onion twins
exclusively. Tor Browser reaches the rest through their advertised WSS
addresses. Both pages keep one canonical recovery address per store and
resolve the transport at dial time.
An installed shell marks the wallet as proxied only
after it applies its own Tor proxy. Every installed platform uses the complete
`torRelays` list in Tor mode and `relays` in Direct mode. Parallel routes carry
the same encrypted coordinator messages. An onion-only coordinator deployment
lists only onion routes in `torRelays`. Explicit public WSS routes use Tor exits.

Installed v3 onion WS sockets use the shared Rust transport. The worker retains
Nostr verification, authentication, retries and readiness. A separate message
port per socket connects it to the bundled page's session-scoped command.
Only the shell supplies the live SOCKS address. Arti receives the hostname,
and the WebSocket handshake uses that stream without resolving DNS locally.
The native client checks the onion checksum, coordinator allowlist, frame and
queue bounds. Recovery sockets can use user-selected v3 onion destinations.
Reset and logout cancel pending handshakes and reads. The WebView retains
normal TLS checks for all WSS sockets and has no plain onion WS exception.

The Android app reaches the Arket relay through Direct WSS or the onion service.
On activity launch, AndroidX WebKit prepares the browser engine asynchronously
before Tauri creates the view. The reminder receiver never starts WebView.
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

### Installed wallet access

The optional biometric bridge on Android and iPhone handles only the current
vault's AES key. The worker verifies the password for enrollment and authenticates
the encrypted vault on each unlock. The Android Keystore wraps the key using
hardware-backed strong biometric authentication. Registering a fingerprint
in system settings does not enable wallet access. Arket checks the generated
key's hardware protection before asking to wrap the vault key, and discards
an unsupported key. iPhone stores the vault key in a local,
passcode-protected Keychain item restricted to the current biometric enrollment.
Neither bridge receives a signing key, phrase or password. Removing biometric
access or logging out removes the device credential. A failed prompt leaves
password unlock available. No payment command accepts a biometric result.

Device lock signals cancel pending unlocks and invalidate the worker session.
On phones a process restart requires authentication. The switcher conceals the
wallet on both platforms. Android also uses a secure window around secrets.
iPhone hides secrets during recording or mirroring but cannot veto screenshots.
Protected copies request local handling and expiry after one minute. Android and
desktop check ownership before clearing. OS clipboard history, third-party
managers and copies made elsewhere can outlive the app.

### Installed window, payment input and resume

The desktop window restores its bounds and maximized state. A second launch
focuses the existing profile. Close-to-tray is off by default. It requires a
usable tray and allows only the existing unlocked worker to keep running.
Lock still ends signing. Quit exits the process. The tray shows at most one dot.
With no live work, a hidden installed wallet pauses market polling while retaining
the cursor. Foreground and network signals use the existing reconnect and
reconciliation path. They never select another connection mode.

A payment URI, shared text or QR image can fill Send after unlock. Native inputs
expire after ten minutes. The iPhone Share extension transfers a candidate string
through a protected App Group file, never the image or wallet data. The desktop
accepts a single dropped raster image. Decoding, network and amount checks,
quote selection and final approval stay in the normal wallet flow.

The mobile trade room saves an expiring, account-scoped locator and scroll offsets
when switching apps. The wallet resolves the locator against its own trades.
A new revision opens the updated room without restoring old offsets. Copying an
amount or chat message never reports a payment.

## Ownership and code map

One Go coordinator/arbitrator owns the PostgreSQL market state. The React/Vite app
communicates with it over Nostr; static hosting/bootstrap can be colocated or separate.
Fresh stores install the schema atomically. A database constraint pins trades to
the signed escrow policy. On restart, read-only checks verify the constraint,
trade and standing columns before any wallet work. An incompatible database
requires a fresh deployment. Startup leaves existing records untouched.

Fresh profiles create wallet, batch registration and swap IndexedDB databases
at versions 8, 2 and 7 respectively. Opening an older schema aborts without
migrating or erasing it. Recovery imports current records only. The wallet
keeps input reservations until a current attempt reaches a terminal outcome.

One worker owns an unlocked SDK wallet, one `createSwapClient` and the SDK's
ordinary maintenance manager. The inactivity timer counts trusted input. It can
be set to 5, 15 or 30 minutes, 1, 4, 12 or 24 hours, or disabled. On desktop and
in the browser, the worker can seal the phrase under a fresh random ticket.
The vault record holds the capsule wrapped by a non-extractable key and local
storage holds the ticket and last trusted activity. A reopen must reacquire
the writer lock and meet the original deadline. An unlocked device profile
can still spend within this window. Explicit lock, logout and expiry remove the
session. Mobile clients omit the reload ticket. A remembered screen or trade
does not bypass fresh authorization.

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
ledger. The SDK intent repository owns wallet batch reservations and recovery.
Activity identifies a completed conversion or renewal from its signed intent and
the wallet’s local contracts. Bitcoin withdrawals require separate output and input
observations before Activity reports broadcast or confirmation.

| Responsibility | Existing owner / source |
| --- | --- |
| Vault, keys, local exclusivity | `web/src/wallet/keys.ts`, `web/src/wallet/vault.ts`, `web/src/wallet/storage.ts`, `web/src/wallet/client.ts` |
| Session composition and command routing | `web/src/wallet/worker.ts`, `web/src/wallet/command-admission.ts` |
| SDK connection, exact dispatch policy, Ark-only views | `web/src/wallet/ark.ts`, `web/src/wallet/input-exclusions.ts` |
| Balance, events, live Activity pages and stateless history | `web/src/wallet/activity.ts` |
| Lightning consent/display and SDK client lifecycle | `web/src/wallet/lightning.ts` |
| SDK batch durability, renewal and boarding | `web/src/wallet/sdk-maintenance.ts` |
| Exact cooperative Bitcoin withdrawal review/receipt | `web/src/wallet/withdrawal.ts` |
| Marketplace consent and execution | `web/src/wallet/trade-runtime.ts`, `web/src/wallet/trade.ts`, `web/src/wallet/financial.ts`, `web/src/wallet/writer.ts` |
| Pending take discovery and selection | `web/src/wallet/pending-takes.ts` |
| Match receipt verification and durable command state | `web/src/wallet/match-receipts.ts`, `web/src/trade/storage.ts` |
| Wallet reservations for seller funding and paid escrow renewal | `web/src/wallet/escrow-reservations.ts` |
| Coordinator input reservations for writer dispatch, seller pairing, Bitcoin disputes, ruling retirement and renewal sponsors | `server/internal/store/trade_inputs.go` |
| Interrupted escrow renewal and registration checkpoints | `server/internal/httpapi/renewal_recovery.go`, `server/internal/store/trade.go` |
| Listing reads, availability and the public offline cache | `web/src/trade/listings.ts` |
| Offer defaults, pricing and payment windows for the wizard and CLI | `web/src/trade/offer-draft.ts` |
| Maker actions in the offer list, trade room and CLI | `web/src/trade/offer-actions.ts` |
| Private trade projection and worker notifications | `web/src/trade/owned-trades.ts` |
| Observer read coalescing, retries and warnings | `web/src/trade/market-reads.ts` |
| Trade guidance, chat access and available actions for both the room and CLI | `web/src/trade/trade-guidance.ts` |
| Trade room progress, connection state and action controls | `web/src/trade/room-view.ts` |
| Trade follow-up rules, room sync and wallet scheduling | `web/src/trade/follow-up.ts`, `web/src/trade/useTradeSync.ts`, `web/src/wallet/trade-follow-up.ts` |
| Chat delivery shared by the room and CLI | `web/src/trade/chat-delivery.ts` |
| Trader chat drafts, message feedback and history | `web/src/trade/trade-chat.ts` |
| Encrypted storage, replication and coordinator restore | `web/src/wallet/recovery.ts`, `web/src/wallet/recovery-store.ts`, `web/src/wallet/recovery-outbox.ts`, `web/src/wallet/coordinator-recovery.ts` |
| Exit collection and explicit Bitcoin execution | `web/src/wallet/exit-collector.ts`, `web/src/wallet/exit.ts`, `web/src/wallet/bitcoin-recovery.ts`, `web/src/wallet/boarding-recovery.ts` |
| Bitcoin dispute verification and handoff | `web/src/wallet/bitcoin-dispute.ts`, `web/src/wallet/bitcoin-dispute-execution.ts`, `server/internal/httpapi/bitcoin.go` |
| Shared Bitcoin script/graph verifier | `server/internal/bitcoin`; saved exits, dispute packages and independently observed settlement |
| Range, bond and allocation policy | `web/src/trade/terms.ts`, `web/src/trade/model.ts`, `server/internal/market` |
| Operator dashboard and signed case review | `web/src/trade/Arbiter.tsx`, `server/internal/httpapi/arbiter.go` |
| Market state, receipts and streams | `server/internal/market` proposes transitions and rechecks them under the row lock; `server/internal/httpapi` authenticates and observes; `server/internal/store` commits and retains receipts |
| Ordered changes and notification audiences | `server/internal/store/changes.go` |
| Coordinator attempt admission, reply retention and replay | `server/internal/httpapi/channel_attempts.go` |
| Wire format | `api/openapi.yaml`, `api/signing.md`; generated `web/src/api.gen.ts` and `server/internal/wire/api.gen.go` |

Owners close their subscriptions and reject stale account/connection results.
`web/src/wallet/command-admission.ts` owns contention and the worker's one financial lane,
shared by commands, matched-trade follow-up and exact take recovery, while independent reads and availability
route around that lane. Its handover classification is shared by the client (posted effects)
and the worker (admitted work); neither check substitutes for the other. Owned trade
projections share the worker's membership read with pending-command discovery but can
render before that scan returns. Take discovery runs outside the lane. Each saved take
rechecks its current pending command inside admission. Acceptance and sync look for
the same offer and actor before reviewing a new take. An unreadable Match blocks
fresh funding for that pair. Other saved takes can still recover independently.
Funding retries reuse only the signed Match for the exact funding operation.

The same admission module tracks one active Bitcoin exit across dispute work and
wallet recovery. It claims ownership before asynchronous setup and keeps it until
cleanup finishes. Pause cancels queued recovery work and signals the active exit
to stop. Locking the wallet ends that ownership.
Dispute work runs outside the financial queue and permits ordinary wallet work.
Recovery review and fee quotes check for an active exit without claiming one.

[Persona grants](web/src/trade/persona-grants.ts) run in batches of four within
one observer pass. Active trades go first. Recent trades, history, room reads
and recipient checks share the result for each trade. A successful retry clears
only that trade’s warning. The channel handles challenges and token replacement.

`web/src/trade/market-reads.ts` tracks each read's coverage, retries and warning
within one observer pass. Market shows listing failures. Trades and Activity
show private read failures. A successful read or a complete reply that covers
the requested revision clears only that read's warning. Opening a public offer
can share the refresh request for that revision. It also requires signed details,
so an opening error follows the selection.
Replacing the observer drops the old warnings and cancels its retries.

Room opens and notifications share an in-flight private read. Each caller
checks its own revision or event sequence against authenticated details
again when the reply arrives or fails. A snapshot or action that already
covers the update can finish the open without another request.

The active snapshot can stop at 50 trades or 4 MiB.
After all grants arrive, the replacement page supersedes the provisional page.
The client checks previously active or pending trades still missing from the
authenticated reads. The same revision can satisfy that check. A live change
promising a newer revision keeps its target across retries.
For recipient recovery, the account projection retains the highest promised
revision across reconnects. Private reads check the trade ID and revision
before asking the worker to check the journal. A stale summary retries without
another change. A recipient check covers only recovery. A pending command or
open room still needs full details.

The projection, worker and room use the same
[trade follow-up rules](web/src/trade/follow-up.ts). The worker continues a
match or seller release even with the room closed. Either trader can renew
escrow. Only the buyer can replace a missing payout before reporting payment.
The worker checks membership and the current authority before acting.
Pairing can finish while the trade still says `matched`. The worker and
[one-shot buyer sync](web/src/wallet/buyer-sync.ts) use the same pairing
steps. A confirmed CLI sync may wait up to ten seconds outside the financial
queue, then read the trade again. Only the same wallet session, generation,
winning take and pairing consent can continue to the buyer's check of both
locks. Reading a trade or waiting for an update grants no authority.
Before reporting success or failure, [wallet follow-up](web/src/wallet/trade-follow-up.ts)
checks the session and latest queued revision. A late reply leaves feedback
pending for the newer check. Saved Take recovery reports its own outcome.
The worker also retains unfinished trade context, recipient payout preparation and
standing claims. When one early return is confirmed, both projections report
the change. Only the participant who received the return can claim standing.

The room compares coordinator revisions only with other coordinator revisions.
A wallet wake or completed recovery during an in-flight check requests one more
pass, even when the reply covers the latest revision.

The private trade projection chooses one row per trade for the room, active list
and history. Authenticated details replace a cached row even at the same revision.
Only accepted details satisfy a detail read and drive worker notifications.
A recipient check covers only recipient recovery. It cannot satisfy a room read.

The listing projection compares revisions from snapshots, pages, live changes and
local commands. A removal wins a tie. If a reconnect omits the selected offer,
its last live revision sets the minimum for a fresh read. Only evidence from the current
observer pass can satisfy that read. An unchanged live summary qualifies, as does
a removal at or above the target even if the row has already disappeared.
Only accepted public summaries can enter the 50-row offline cache. A cached
revision sets no minimum and grants no authority to take an offer. Opening an
offer keeps the signed reply with that selection so a later open checks again.

Every Match receipt must identify the signed command, trade, taker and accepted
consent. The wallet verifies the trade before merging the receipt into its command
slot. A competing reply preserves the first verified receipt and the saved transport
attempt. Archive import verifies the page's Match receipts before merging the batch.

[Trade Lab](web/src/dev/trade-lab.tsx) runs at the root of a dedicated loopback
listener in unpinned development builds. It renders the shared trade, list, review,
preset, backup and activity components with simulated trades and in-memory actions.
It opens no wallet storage. Its content security policy allows local artwork and
same-origin frames while blocking workers and network connections to services.

[Offer drafting](web/src/trade/offer-draft.ts) applies the current market policy to
the maker's selections and prices both ends of the range at the same rate. The
wizard and CLI use the permitted premium closest to zero when the maker omits
it. An explicit zero must pass the same checks as any other premium. The callers
parse their inputs and collect funding consent separately.

`OfferPresets` owns collection editing and retry feedback. `OfferWizard` applies presets
to the current offer draft. Presets use account-scoped encrypted settings (`offerPresets`
in `web/src/wallet/storage.ts`). A preset holds only editable offer preferences. For
each payment method it saves the method ID and chosen duration. The wizard applies
current payment classes, time limits and chat rules when reopening the preset.
Creation still requires validation, rate review, a fresh persona and explicit funding consent. `offerPresets` orders admitted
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
old Bitcoin rows nor waits for the explorer. Ordinary Ark sends keep checkpoint
signatures for the separate finalize request so the provider cannot finalize at
the first disclosure.

- **Ark Send.** Calls `Wallet.send` directly with `maxChangeFee: 0`, checking known
  exclusions before selection and exact inputs at dispatch. SDK finalization and
  independent exact-recipient output observation are distinct: confirmation shares one
  read outside the financial queue, woken by owned SDK events or reconnect, with one
  coalesced follow-up for hints during a read. Failure retains the operation ID and never
  initiates a replacement. A standalone Lightning address or LNURL can advertise
  a direct Ark destination. Arket validates the selected option, network, operator,
  amount and expiry and binds review to the resolved address. Confirmation never
  repeats the callback. Explicit Lightning requests still use the invoice flow.
- **Lightning.** The worker uses Swap's Solver Discovery for outgoing quotes and
  the Arkade Money receiver for new invoices. The wallet checks the unified HTLC
  before funding. The [weekly watch](scripts/solver-watch.mjs) compares the signed
  Lightning terms and registry on both networks against reviewed values. It
  cannot change wallet routing. For an outstanding funded send, [the backup worker](web/src/wallet/lightning.ts)
  saves the swap terms and prepares a separate Bitcoin refund for output 0.
  It reuses verified input ancestry and signed funding checkpoints when available.
  Otherwise collection depends on the indexer and Bitcoin reader. A swap record
  alone can therefore precede a usable exit package. Independent Bitcoin recovery
  reads the same `rfq:<id>` history as swap backup. A missing parent withholds that
  swap’s terms while other exits stay readable. Full restore requires every parent.
  [The local SDK exit handler](web/src/wallet/exit.ts) selects the sender-only
  refund with its own relative delay. A saved incoming claim instead requires the
  receiver key and matching preimage. Saving a package never broadcasts it.
- **Maintenance and Bitcoin L1 (`VtxoManager` and `Ramps`).** Online renewal, swept
  recovery and Bitcoin conversion use `VtxoManager`. The batch adapter requires a durable
  SDK intent before registration and durable round/forfeit data before disclosure;
  automatic maintenance is zero-fee only. Paid Bitcoin → Ark conversion (`Ramps.onboard`)
  and cooperative Ark → Bitcoin withdrawal (`Ramps.offboard`/`offboardExact`) capture an
  unsigned SDK plan at `settle` for review, then rebuild and compare the exact inputs
  (set-equivalent order), destination, gross/net, fee and change at confirmation. Publish
  the returned withdrawal intent ID before observing Bitcoin output and Ark input
  retirement; SDK completion is distinct from broadcast and Bitcoin confirmation.

The SDK owns one maintenance poll with its own failure backoff. When receiving
is enabled the next delay is 20 seconds at rest and 10 seconds while Receive
is open or a Bitcoin deposit is pending. With receiving disabled the SDK uses
its default delay. Opening Receive never starts a second poll. The wallet
still listens for incoming transfers on its existing subscription.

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
locators retain each fresh HD address, descriptor and default contract parameters.
Recovery verifies the descriptor and script before installing that payout address.
Wallet funding inputs and change retain their actual SDK contract type, including
executor contracts and delegated outputs found during phrase recovery.

Seed restore watches the operator-based executor contracts shared by Arket and Arkade Money.
From those watches the SDK also scans its pinned historical emulator addresses,
including rotated receive keys. The executor no longer needs to advertise an emulator key.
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

Shared exclusions (`web/src/wallet/input-exclusions.ts`) combine the current
financial journal, escrow reservations, native SDK intents and unresolved swap
attempts. Each exception applies to its own source. Seller pairing can use its
publication's sale reserve only while no other claim covers that outpoint.
Registration checks all other claims before and after saving the attempted SDK
intent. Unknown bindings pause spending. Known bindings reserve only their
exact inputs. Trade funding saves its inputs in the market journal before
disclosure. Resuming a trade never sets or clears an ordinary-payment marker.

Seller funding and paid escrow renewal each reserve inputs under the original
signed command. The wallet reconstructs a missing command slot from the encrypted
record. A definitive refusal must be durable before the wallet releases that
command's reservation. An input stays excluded while any other reservation needs it.
During Bitcoin dispute approval and handoff, the seller can replay the original
pairing as part of unrolling escrow. The signed pairing receipt, pairing transaction
and each replayed checkpoint must match. This leaves the stored reservation intact
for ordinary payments and preserves every independent claim on the same inputs.
The [coordinator](server/internal/store/trade_inputs.go) locks distinct outpoints
in order and reads reservations in a new SQL statement after the wait. Writer
session locks span transport. Dispatch may reuse a trade reservation only for
the same trade, generation and operation. While those locks are held, dispatch
uses the same PostgreSQL connection for replay, take grants, return authorization
and the current participant view. The Ark provider readiness check and dispatch
run outside a SQL transaction. A confirmed seller pairing conflict
commits a refusal under the transaction locks. A Bitcoin dispute can retry after
an overlap clears. A busy renewal sponsor can be retried without retiring the
approval. A database failure leaves the wallet's inputs reserved for the original command.

Offline renewal uses the executor on Mainnet and Mutinynet. Arket registers its
ordinary receive contract with Arkade Money's 30-minute renewal window and 1,000-sat
fee cap per renewal. The current operator signs the renewal path alone and enforces
the destination and fee policy in its software. Pausing offline renewal stops new
registrations. Existing watches keep their original terms.
Trade escrow uses separate permissions for its current outpoints. A saved
approval can renew those outputs while both wallets are offline. The next
replacement requires a fresh signature from an unlocked participant.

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
3. Advance from independent Ark observation. When an interrupted submit has no
   saved reply, pending transaction or recoverable writer receipt, the wallet can
   recover Ark's signatures by transaction ID. It verifies them on the original
   transaction and every saved checkpoint. Missing or invalid signatures leave
   the inputs reserved. Finalization still requires fresh writer authority.
   Writer reconciliation binds SDK-parked sub-dust change to the exact transaction ID while
   requiring the indexer to match every spendable Taproot output.

While the buyer waits for payment readiness, the wallet independently checks the
seller's signed ancestry against Bitcoin using the existing exit verifier. It asks
the configured Bitcoin reader about declared commitments and follows published
spends only. A confirmed conflicting transaction spending the exact output replaces
payment advice with a warning. An earlier payment remains reportable. This check
runs in the background and can finish after the payment window opens. Missing
evidence does not establish a conflict or guarantee Bitcoin backing.

Each publication or take funds one escrow output at index zero. The wallet derives
its role, amount and script from the saved trade and member with `fundingTarget`.
A seller can add principal to a deposit. The signed transaction binds the inputs
and change outputs. Recovery saves one wallet contract per distinct script.
The coordinator still tracks the locks of both participants.

Financial approval diagrams in `web/src/trade/signing.ts` and `web/src/ui/SigningFlow.tsx`
show the individual contributions and payouts using `fundingContributions` and
`payoutAmounts`. Drawing a review reads no provider and prepares no transaction.
Reporting payment leaves Bitcoin in escrow, so it has no transfer diagram.
The web dialog, CLI and MCP use the same captured payout, buyer fee and
authorization for release after renewal. The wallet still checks and signs
the payment report against the current escrow.

### Publish and accept latency

Publish and accept wait only for connection, reservation admission, exact terms and the
action's own funding checks. They can proceed while unrelated SDK discovery, historical
receipt observation, backup replication or exit collection is pending.
The [trade writer](web/src/wallet/writer.ts) owns lease reuse, claims and
reconciliation. If a saved take still needs dispatch, one status read supplies
the idle fence for the claim. Only the exact operation in the same trade
generation can resume. The wallet rechecks authority before dispatch and
SQL validates the fence atomically.

In `tradeCommands.sendReceipt`, a newly prepared in-memory service attempt is retained
through its durable save and sent directly without a historical-reply query; attempts
loaded after interruption still perform receipt/reply recovery. Within `FinancialJournal`,
`phase` supplies the exact authenticated payload already read for the current operation
(bound to account, entity, event/digest and session), while mutable dispatch, service
attempt, replica metadata and reservations are read or merged at their atomic boundaries.

Dispatch, batch resumption and sync use the same command refusal rules. A
retryable refusal can clear the transport attempt while preserving the signed
command. A lost reply or unavailable coordinator preserves both. A delayed
refusal cannot replace a newer attempt or an accepted command receipt. Only
the reservation owner can record a subsequent definitive input refusal and
release that command's inputs.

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
| Publish and accept | Maker publishes their bond, then can leave. Takers can fund competing takes while the listing remains visible. Only one wins. Each losing taker can recover their contribution. |
| Finish funding | For an eligible automatic buy or fixed sell offer, one transaction can fund both sides while the maker is offline. Otherwise the maker’s contribution moves separately under the applicable approval. |
| Authorize payout | After verified funding/pairing, buyer saves the exact payout authorization through the existing journal and command owner; seller need not be online. |
| Chat and payment report | After sending fiat, the buyer signs a payment report. Both release paths require this report. It also authorizes the same distribution after verified renewal. |
| Release | The seller checks their account and approves the exact payout. The buyer can be offline. The wallet saves the signed transaction and checkpoints before finalization. Full Bitcoin ancestry is collected separately. |
| Cooperative refund | Both consent to exact returns, in separate sessions if needed; the executor then finishes without a live peer recovery acknowledgement. |
| Early cancellation and Ark ruling | Preserve the existing unilateral return and permitted-trader-plus-arbiter policies. Each independent return can finish separately; no new signature from an absent non-executor. |

- `PayoutPreparation` and the recipient's encrypted `submit` phase retain the exact
  provider response and checkpoints without requiring full ancestry; `preparePeerPayout`
  and `FinancialJournal.finalRecord` rebuild the final phase without signing or submission.
- Commit immutable verified preparation through the signed `prepared` command and SQL
  owner (one in trade details, or one per independent early-return leg), binding operation,
  trade/generation, network/service, authorized inputs, outputs, fees and recipient. The
  executor saves the exact authorization before transmission. The coordinator
  commits it before provider dispatch. The wallet verifies the returned receipt.
- The wallet can attach the signed completion for that precise revision and
  operation. The coordinator records it only after independent Ark observation.
  An interrupted observation uses the [same worker as a funded take](server/internal/httpapi/pending_observations.go).
  The wallet retains each command separately and checks the outputs locally
  before accepting the completion receipt.
- `tradeCommands` in `web/src/wallet/trade-runtime.ts` handles the individual
  receipts for `prepared` and `complete`, including commands sent together
  without their own transport record. The unlock scan finds older trades that
  need details. When authenticated details arrive directly, wallet follow-up
  checks the pending command index for that trade and actor even after a
  terminal update. A one-shot reader waits up to ten seconds for the first
  passive attempt if the wallet is free. Passive follow-up and active sync use the same
  receipt checks. A missing receipt retires a command only after an authenticated
  trade in the same generation advances past its signed revision. Passive
  follow-up never dispatches a command.
- On unlock, reconnect and fresh restore, recover membership, verify the approvals
  and `prepared` material, and save the recipient phase in the encrypted journal.
  This also applies to terminal trades and older memberships outside recent pages.
  For those memberships, read the generation and recipient operation locators from bounded
  authenticated summaries before requesting full details. An ordinary release requires the
  encrypted buyer authorization for the exact transaction. For a release from renewed
  escrow, the buyer's wallet verifies the signed payment report, renewal history,
  seller approval and fully signed preparation before importing a recipient record.
  Refund, ruling and early-return recipients can also import verified signed consent.
  Recipient records cannot submit payments.
- **Accepted tradeoff:** temporary dependence on coordinator retention and availability for
  preparation that an absent recipient has not yet imported or replicated. The coordinator
  cannot alter the signed payout or spend alone, but losing its only copy before recipient
  import can lose required recovery material.

Encrypted Nostr hints wake authenticated SQL cursor reads (`changes`). Private chat shows
a pending bubble immediately. Once the worker saves the signed command, the outbox
tracks that exact ID across trade switches. A failed save leaves the text available
to edit or retry.

## Combined coordinator/arbitrator over Nostr

One configured service and PostgreSQL authority serve all market roles (`web/src/service.ts`,
`server/internal/httpapi/channel.go`, `server/internal/httpapi/channel_transport.go`).
`/service.json` pins network, service public key and one to three relays. Go uses pinned
`fiatjaf.com/nostr` and TypeScript uses pinned `nostr-tools` (NIP-44/NIP-59). Generated
schemas and `api/signing.md` own exact wire and signing shapes. The wallet HTTP
listener serves static assets, bootstrap, operational health and optional relay
proxies. The dashboard serves its own assets and operator requests separately.

Requests bind protocol, network, service, UUID, operation, exact payload digest, reply key
and two-minute expiry; replies bind the canonical request digest (including payload digest,
reply key, expiry and session-token hash). Observer challenge proofs bind the reply key,
and persona grants (`authorize`) share the worker/channel owner across display and
financial callers: token replacement invalidates grants before private reads and permits
one reauthorized private-read retry, while mutations retain receipt-first recovery. The
attempt module keys each authenticated request by author and request ID. It rejects
changed content, coalesces identical requests across relays during execution and
publication handoff, and replays the retained reply on the control lane. Replays
keep the original chunk identity, count and expiry. A busy lane leaves a new
request free to retry and an existing reply available for replay. Durable command
receipts remain with the application.

Multipart envelopes use bounded 16,000-character ASCII base64 chunks (`kind 58724` rumors
inside NIP-59 seals/gift wraps) and reserve completion capacity before admission:
application events are capped at 128 KiB, messages at 12 MiB encoded, Go business payloads
at 8 MiB, partial assembly at 64 MiB across at most 64 groups, Go execution at four effect
jobs and four control/read jobs, and retained responses at 64 MiB across 4,096 identities
(reserving 12 MiB per executing request until completion). The browser bounds pending
requests to 16/64 MiB of event bytes and outstanding frames to 16 per route plus 64 MiB.
The channel releases incomplete replies when a one-shot request or the writer's
bounded retry finishes. It then rechecks blocked replies. A saved command can
resume the same attempt and fetch only the missing packets.
Completed business work releases its execution slot independently of slower publication
routes; each connected Go route retains at most eight publications and 64 MiB of encoded
result references. Funding observation bounds its batched indexer read to five seconds (or
the shorter caller deadline).

`web/src/wallet/client.ts` coalesces offline/hidden and focus/online transitions into one
deferred wake for the unlocked worker. For pending work at resume or the request deadline,
`relayHints` coalesces one on-demand zero-match query per established connection: a real
`EOSE` within six seconds confirms a responsive socket, while silence closes only that
socket. Relay failure deadlines sample 0–20% positive jitter once per route failure
window, capped at 60 seconds. The worker session owns a public relay pool for coordinator traffic. Wallet backups authenticate via NIP-42 on their own connections.

Trade updates use the authenticated `changes` operation: public listing hints carry
listing data only, while private rows project committed action, state, sequence, time and
roles through the event's original audience and current persona grants, with device-local
encrypted read-through sequences (`tradeUpdateRead` in `web/src/wallet/storage.ts`).
The store locks affected trades before ordering events in the same transaction.
The private event supplies the sequence and time on the receipt. A public listing
change also wakes the market. Otherwise the notification goes only to the private
event's audience, including when a renewed offer remains paused.

The client uses `web/src/trade/market-reads.ts` to decide which updates require
newer trade details. Only a trade change advances the sequence on those details.
Chat messages, private arbitrator replies and escrow follow-ups advance the
cursor and read positions independently. A trader chat message wakes the
conversation. A read receipt wakes only the sender. An arbitrator reply wakes
the addressed trader's private thread.

One [chat session](web/src/trade/trade-chat.ts) keeps drafts by trade, offer
generation and participants until the wallet locks or the account changes.
The room and CLI [listen for delivery](web/src/trade/chat-delivery.ts) before
saving a message. They match outcomes by trade and signed message ID, even if
the outcome arrives first. Ending the wait leaves wallet retries intact. A verified
transcript can also confirm a pending message. A reconnect checks the live
cursor. A change of state or escrow outpoints requires fresh
chat admission. At most two live rooms retain their last 100 messages for
reopening. Frozen chat reads the complete transcript separately. The wallet
worker owns persistence and retries of signed commands.

Until payment opens, the seller signs each message with `holdForPayment` bound
to the current generation. The [private queue](server/internal/store/pending_chat.go)
shares the transcript’s byte limit and command IDs. Only the seller sees these
messages. The payout transition appends unexpired messages in order after the
last visible message in the same transaction. Any other exit from `matched`
discards them. They cannot trigger peer alerts, advance the shared cursor
or enter dispute evidence while pending.

The [participant read](server/internal/store/chat.go) returns one snapshot of
shared messages, pending messages and exact read IDs for both directions.
The [room](web/src/trade/useChatReadReceipts.ts) acknowledges incoming text
visible in the focused, unlocked app. No alert or background fetch marks it
read. A participant can turn off sending and displaying receipts per device.
Acknowledging messages changes no trade revision and sends no notification.

Installed apps and supported browsers show live alerts while the unlocked wallet
is out of focus and connected. The existing authenticated observer works over
Direct or Tor. Reauthorization checks the latest event per granted trade against
the first session cursor and per-trade sequences. Browsing history is silent.
A tap can open a known room after unlock or the inbox. It grants no approval.
Mobile alerts use a salted local tag that resolves only against loaded trades.
The native bridge accepts fixed categories and an optional locally rendered
portrait on Android and Linux. Discreet mode omits the portrait and event type.
Local alerts require no push token or third-party messaging service.

For active trades, an automatic background lock on Android, desktop or a
notification-enabled tab can leave a limited listener. Before erasing its
keys the wallet worker signs a permit with its temporary observer key.
It binds the deployment and service, a fresh sealed reply key, the existing
session hash, a minimum observed cursor and a six-hour expiry. The worker
discards the original channel, session token, observer and wallet keys.
Only the new reply channel and permit remain in memory for checks.

The sealed `notices` operation takes no wallet session token. It verifies the
permit and rechecks the live session, persona grants and private event
audience. The result is a cursor and a single flag indicating a relevant
change. No trade ID, message, amount or signing authority is returned.
The listener checks about once a minute and on reconnect. A lost response
keeps the previous cursor. The OS sees a generic alert that opens the inbox
after unlock. Manual locking, unlocking, another tab taking over, rejection
or expiry ends the listener. The original session can expire sooner.

The current session and verified trade revision also gate local deadlines.
The maker and buyer warnings start in the last fifth of the recorded funding
and payment windows, capped at five and fifteen minutes. A listed maker can
get an expiry warning up to thirty minutes before delisting. A taker can get
a recovery reminder at the funding cutoff. An eligible escrow still awaiting
renewal can trigger a check one day before expiry. A trader who still owes a
statement can receive a reminder during the final two hours of a dispute’s
response window. Submission retires that trader’s reminder independently.

The wallet replaces up to 48 pending reminders when the plan changes. A
successful schedule suppresses duplicate live reminders. A failed request
leaves live alerts available. Android keeps one inexact alarm and rechecks the
latest plan on delivery or reboot. iPhone, macOS and Windows use OS scheduling.
Linux keeps one process timer while Arket is open, including in the tray.
Each desktop reconciles delivered deadline alerts against the current plan
without withdrawing a newer live update.
Known deadlines can survive wallet lock. Logout clears the plan. While offline
a device can miss a cancellation or replacement, so reminders always require
checking the current trade. They create no coordinator events or signatures.

Android and iPhone expose notification settings and a test in Trade updates.
Android can keep the existing subscription alive with a quiet foreground
service on leaving the app. Screen lock switches to the limited check.
The service stops on return, manual lock, closure of the last active trade
while unlocked, task removal or timeout. It holds no keys, opens no connections
and cannot restart a closed wallet. Suspension, denied permission or an outage
can delay or prevent live alerts. Native delivery requires no browser push
subscription or vendor messaging service.

On supported secure browser origins, the Trade updates inbox offers a one-time
permission request. The unlocked tab posts alerts directly with the Notifications
API and a locally rendered portrait. Browsers requiring persistent notifications
use a service worker scoped to an unused subdirectory under the asset path.
The worker handles local taps and identifies the originating tab with an opaque
browser client ID. Closing or freezing the tab stops local delivery.

### Closed-browser alerts

[Web Push](docs/web-push.md) requires separate consent in Trade updates on the
HTTPS site. The wallet never registers for push on an onion origin. The sealed
`web_push` operation binds the exact request, service, deployment, relay channel,
observer and timestamp to the wallet’s coordination account. The signature domain
is `arket.web-push.v1`. The coordinator records a short-lived digest of accepted
changes to prevent replay across reconnects and restarts. Subscriptions expire
after 30 days. On unlock, a wallet with fewer than seven days remaining can renew
an existing subscription. Renewal cannot recreate a removed subscription.

The optional coordinator worker subscribes to the existing PostgreSQL event
listener and resumes at a durable cursor. It verifies the original private
audience against authenticated account recovery bindings and applies the
[locked-session notice policy](server/internal/store/notices.go). An empty
provider POST wakes the notification worker. A generic alert opens the fixed
`#updates` inbox through normal unlock. No URL, account or trade data travels
in the push body. The service worker has no wallet session, signing keys,
trade access or control over wallet pages.

### Telegram alerts

The lazy settings screen calls the wallet worker over the existing sealed
service channel. The `telegram` operation verifies a separate Ed25519 signature
over the account, deployment, service and session identities, timestamp and
exact request digest. A fresh observer session alone cannot read or change
alerts. The app never receives the bot token or the Telegram chat ID.

A one-use start token binds a private chat to a pending request. The signed
wallet confirms the code sent to that chat. Both expire together after ten
minutes. Five failed attempts cancel the connection. Pending preferences
survive a wallet restart. Saving a new version discards the previous queue and
sets a baseline at the current event sequence.

The coordinator reads committed events independently of the financial path.
The notification consumer projects only account, trade and actor bindings
from dual-signed recovery rows. Private messages require membership in the
original event audience. The maker’s confirmed deposit pairing can prompt
the taker to open Arket even if payment readiness needs the buyer’s wallet.
The bot waits five seconds and rechecks the pairing before sending to avoid
a stale prompt. Private arbiter replies notify the recipient without the
message text. For trader chat the first message and the first after more
than five minutes of silence notify only the other trader. Both sides reset
the gap. The coordinator compares committed event times and drops queued
chat alerts when the room closes. It never reads chat content to do this.

For private trade alerts the bot uses only the configured HTTPS wallet origin.
The URL fragment carries a fresh salted tag, using the same format as local
reminders. Someone who already knows a public listing ID can test it against
the tag. The wallet matches the tag against its own trade IDs after unlock
and opens the trade through the usual authenticated read. The optional app link
accepts only `arket-trade://open/` and 64 lowercase hex characters. Unknown
targets open Updates. A link cannot authorize a trade action.

New offers use the committed public summary, skip
the subscriber's own listings, and recheck availability before sending.
The event cursor, partial fan-out position and queued messages commit together.
A separate update offset advances with bot commands. Delivery uses short
leases, per-chat ordering and retry backoff. Telegram may deliver a duplicate
if its acknowledgement is lost. A disconnect or block removes the chat's
subscription, participant projection and pending alerts. A send already in
flight may still arrive.

### Relay runtime and replaceable service wrappers

The relay runs stock `strfry`. `relay/strfry.json` pins its Git commit, submodules
and executable checksum. `relay/strfry.Dockerfile` pins the builder image and
signed Debian snapshot for the compiler and libraries. `scripts/prepare-strfry.mjs`
builds without network access once those inputs are ready and verifies the
executable before use. `server/cmd/relay-policy`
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
edit only recovery locations. The coordinator disables the Go client's synthetic end-of-history
timer so queued requests survive a slow reader. The [Go client patch](patches/nostr-subscription.patch)
uses the subscription's existing close mutex during delivery. This prevents a concurrent
send and close when a relay disconnects. All relays use standard Nostr messages.

## Trade authorization and money

The wallet and coordinator use integer sats and fiat minor units with canonical decimal
wire values. Both parties sign `arket-market-v5`, which binds the two-output escrow
and its payment and renewal rules. Currency ranges are inclusive. Both the publication
estimate and the accepted trade must fit the signed sat limits (default 22,000–5,000,000). The shared catalog
(`server/internal/market/catalog.json`) contains 80 currency codes, 89 named
payment methods and a Custom category with speed classes and local assets. The
[24 gift card and code options](https://github.com/RoboSats/robosats/blob/3073bddac8dbbec7fa1fb4f0b31505aad6532457/frontend/src/components/PaymentMethods/MethodList.ts)
share one icon and use regular timing by default. The generic Amazon filter matches
all Amazon regions. Operator limits and signed terms always use the exact method.
The coordinator averages fresh
[public BTC prices](docs/market-prices.md) in the background and signs each requested
currency quote (`arket.rate.v1`, source `market`). A retained quote remains verifiable after the acceptance deadline.

The offer form, market filter and Telegram alert filter share a
[per-currency order](web/src/trade/payment-order.ts). It favors common local and instant
methods using the [World Bank fast payment tracker](https://fastpayments.worldbank.org/global-tracker),
[regional payment data](https://www.interac.ca/en/company/about/corporate-year-in-review/) and
a December 2026 sample of public offers from [two RoboSats coordinators](https://github.com/RoboSats/robosats/blob/main/frontend/static/federation.json).
These are static suggestions. No Arket trade history is collected to rank methods.
Other methods retain catalog order. The picker still applies the coordinator's limits,
the EUR restriction on SEPA and the configured SWIFT routes. A trader's selections
keep their original order through signing, display and recovery.

A maker can enter a public payment name of up to 40 Unicode code points.
The signed ID is `custom:<name>`. It stays intact in listing summaries, the
taker’s selection, proofs and restored terms. The bare `custom` ID is reserved
for the operator allowlist, timer rules and filters. Custom names cannot
contain a vertical bar, which separates proof fields. Telegram alerts show
the category once and omit the user-entered names.

USDT, USDC and Monero (XMR) use the signed payment method IDs `usdt`, `usdc`
and `xmr`. Traders handle these payments in external wallets. The selected
currency still prices the offer. Arket does not convert or verify the external
transfer. The three methods use the regular payment window by default.

Currency amounts stay fixed while an offer is open. The maker chooses a signed
`premiumBps` price adjustment, default zero, from `-9999` to `99900` basis points
with new offers restricted by the coordinator (default `-10%` to `+50%`).
Positive always means a higher Bitcoin price for both roles. Convert with
`base rate × (10000 + premiumBps) / 10000`, rounding resulting sats upward. The taker
reviews and accepts a fresh signed rate (at most 15 minutes old), exact currency amount,
sats, fees and inputs. The maker's deposit is fixed at publication using the maximum.
The taker's deposit uses the accepted sats. Both fees use the accepted principal.

`marketconfig.Load` initializes the [coordinator policy](market.example.jsonc) before serving
requests. The wallet learns the new-offer rules through the authenticated configuration
call. A non-default `economics` object travels in both draft and match consents and the
trade row, including public listing projections, receipts and restored snapshots. Absence
selects the protocol defaults. The default deposit is 5% and the default maker
and taker fees are 0.5% and 1%. Database bounds cover the full protocol envelope.
The [fee checks](server/internal/market/economics.go) reject settings that would produce
sub-330-sat outputs. Both implementations recheck actual payouts after repricing an offer.

`draft → listed → matched → funded → payment_sent → releasing → completed`

| Action | Current authorized outcome |
| --- | --- |
| Unmatched offer withdrawal | Full maker bond, no fee; atomically excludes matching |
| Unilateral cancellation before payment readiness | The signed penalty applies to the matched deposit. The coordinator receives its share rounded down. The peer gets the remainder. The principal and unused deposit return intact. Peer returns their own contributions independently, without consenting to cancellation. No trading fee. |
| Cooperative full/partial cancellation | Both consent to exact returns of observed locks; no fees/penalties; reconcile pending funding first |
| Decline/retract pending cancellation | Revision-checked restoration of prior state/approval; retain chat/drafts |
| Fully funded dispute | The ruling allocates principal and both deposits among the buyer, seller and platform. No separate trade fee applies. |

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
signed `accept_ruling` commits its executor and role-specific payout bundle under the
trade-row lock (`arket.ruling-selection.v1`). That trader must then sign the spend.
Bitcoin preparation binds `bitcoinSelection: true` in `accept_ruling` and checks the
operator authorization against the current ruling ID.

Opening a dispute also signs a zero-fee `DisputeRefresh` (registration, queue proofs and
`SIGHASH_ALL | SIGHASH_ANYONECANPAY` partial forfeit PSBTs) over both paired escrow
outputs, preserving both amounts and naming the arbiter as batch cosigner
(`server/internal/market/dispute.go`, `server/internal/httpapi/arbiter.go`). This allows
`dispute` admission after VTXO expiry if both outputs remain unspent. Signing a
ruling requires both current outputs to cover another 48 hours; reviewing an expiring
dispute starts the authorized zero-fee batch while keeping the case open for evidence,
retaining the registration ID and replacement outpoints in a durable SQL receipt and
waiting for active batches during planned shutdown. Saving a returned registration ID
has at least 30 seconds of its own, even when the three-minute batch deadline expires.
Allow four minutes for the coordinator to stop gracefully when configuring a service
manager.

Each renewal includes two short-lived [queue authorizations](web/src/trade/renewal-queue.ts).
The wallet signs lookup and deletion for the two escrow outpoints only. It stores
the signatures and expiry. The [coordinator](server/internal/market/renewal_queue.go)
reconstructs the messages and verifies the signatures against the registration.
Neither proof has a payout or includes a fee sponsor. The wallet allows 48 hours
past the earliest expiry it observed on Ark or the signing time, whichever is
later. Without that observation the wallet uses 45 days from signing, regardless
of the coordinator's displayed deadline. Admission checks coverage.
The coordinator stops starting batches ten minutes before permission expires.
After a long outage, either participant can sign again for the same coins.
Only a fresh, validated lookup and cancellation proof can clear a stale request.
A saved ID can still resume. If signing shares might have left, the coordinator
keeps observing the original batch. Proof expiry never invalidates a completed
renewal.

[Recovery](server/internal/httpapi/renewal_recovery.go) uses the same SQL receipt
throughout. A registration attempt gets a fresh owner token. The worker
has three minutes to finish. A missing registration receipt gets another
30 seconds for a late reply. Binding a commitment before nonce exchange
starts a new three-minute signing deadline. A lost database reply allows
continuation only after the worker reads back its own checkpoint. Each callback
passes the receipt returned by the store to the next step.

| Last durable step | How the coordinator recovers |
|---|---|
| Registration started | Keep all inputs reserved. After the session and receipt deadline, look up the exact signed request. |
| Registration ID saved | Rejoin that registration. If it has left the queue, wait for the session to end. |
| Commitment and leaf saved before nonces | After the session, a conditional SQL update can fence the previous worker if it never released signing shares. |
| Signing shares may have left | Observe only that commitment and leaf. Require the original inputs to be retired and the exact replacement outputs to be observed. |

Restart and retirement both claim the exact prior receipt, reconcile the queue
and verify both escrow outputs. Only an exact queue match
permits deletion. Ark matches overlapping inputs at deletion time. Its
[API](https://github.com/arkade-os/arkd/blob/v0.9.28/internal/core/application/service.go#L3198)
cannot atomically compare and delete an exact registration. Arket keeps the
inputs reserved and stops if inspection shows another request. Up to six
deletion attempts, five seconds apart, recheck the queue even after a lost
response. The coordinator rechecks the escrow and fee
inputs before registration. An empty queue alone can never prove failure.
If the fee or signer has changed, retiring a recovered approval also releases
its exact sponsor reservation in the same SQL transaction. A new fee needs
a new approval. A cleared free renewal can resume when it is free again.
An unresolved signed batch stays reserved and may require provider reconciliation.

**Provider key rotation.** The [wallet](web/src/deployment.ts) and
[coordinator](server/internal/deployment/signers.go) pin one active signer and
an ordered list of retired keys per network. New deposits and matches require
the active key. An unmatched maker can request the deposit back and relist.
Preparation, match and take return share the
[funded take eligibility rules](server/internal/market/take.go). A retired
signer rules out a match even with a fresh rate. The coordinator observes both
outputs before locking the trade. After acquiring the trade, operation and
standing locks, it samples one decision time. The market checks the listing,
signed rate, latest match time and both output lifetimes at that instant.
The same instant sets the signed match time and starts the funding window.
The take observation keeps its original time and the taker's output expiry.
The winner, trade and command receipt commit together. A winning take or
uncertain funding cannot receive a return authorization.
Saved operations keep their original terms for reconciliation.
A funded escrow can move forward to the active key before its usual renewal window
when Ark still advertises the old key and permits migration. One participant
authorizes the new scripts. The wallet and coordinator require one entry for
the retired signer in the provider’s live response. A dated cutoff must leave
time for a full session. A zero cutoff allows immediate migration while the
key remains listed. An unrecognized successor needs a reviewed profile update.
A previous approval cannot be redirected.

The trade retains its original operator and records the replacement signer on
both locks. The wallet and coordinator independently rebuild both contracts,
preserving their amounts, participants, spending paths and time limits. They
verify each original receiving key and fee destination
before deriving the corresponding scripts for the new signer. Renewal proofs
link the replacements to the original payment report. No extra spending branch
is added. A further renewal needs a signature over the new pair.

A ruling awaiting trader approval can be reissued after renewal with the original
allocation, permitted executors and evidence. Accepted payout recovery keeps
its exact operation.

Under the serialized `dispute` transition, trader-to-trader chat freezes. Each participant may
submit one encrypted statement (`arket.dispute-evidence.v3`) with either the entire frozen
conversation (including plaintext salt openings for `arket.chat-opening.v1` commitments,
without disclosing the shared conversation key) or no chat. Chat admission caps the signed
conversation at 512 KiB under the trade-row lock; evidence parts total at most 1.5 MiB
within the 2 MiB command limit.

For every dispute the server records `statementDeadline` at opening plus 86,400 seconds.
The locked transition rejects late statements and waits for both submissions or that
deadline before accepting a ruling. A missed statement does not decide the award.
The arbiter reviews the available records and signs the sorted statement IDs. With no
submissions, the signed ruling must include an empty list and the exact elapsed
deadline in `noStatementsAt`. Renewals and financial checkpoints preserve that
decision. A dispute without a valid deadline cannot accept evidence or a ruling.

Each trader has a distinct encrypted conversation with the platform arbiter.
The wallet worker exchanges signed NIP-44 envelopes over `case_chat`. The platform
can decrypt them with the arbiter key. Only an authenticated Amber operator can
use the administrative plaintext interface. Signatures bind the trade, dispute,
participant, author, message ID and ciphertext. The separate `case_chat` table
bounds each author to 100 messages of up to 2,000 UTF-8 bytes per thread. A new
arbiter reply emits a content-free update addressed only to that trader.
The disputes dashboard lists the roles awaiting a reply when a trader wrote
the most recent message in an open thread. It never loads message text or
identifiers into the list.
Messages do not advance the trade revision, change the deadline or enter the
frozen transcript. Appends and rulings lock the same trade. The server checks
both reviewed conversation tails under that lock before committing a ruling.
The first ruling closes both threads for writing, including during later renewal.

Home and Activity trade entries are read projections of SDK/journal observations and
authenticated trade context (`web/src/trade/activity.ts`). Account recovery selects at
most ten recent full trade rows in one SQL snapshot bounded to 4 MiB. If a zero-award
trader was offline, one session-owned SDK bulk script query reconciles missing outcomes
and updates verified transaction IDs atomically as display metadata on the recovery record
with per-binding backoff.

An accepted Ark ruling can renew expiring or recoverable escrow when its exact payout has no
writer operation or payout preparation. The selected trader authorizes renewal.
The coordinator fences the original payout under the same operation and input
locks used for dispatch before any batch effect. Once the renewal is accepted, a
revised expiry estimate cannot cancel it. Batch registration still requires the
exact unspent contributions and a fee matching the signed approval. Observed renewal preserves the
two contributions, the original signed award and the selected executor.
The replacement payout binds the renewed outpoints and requires fresh exact
consent from that executor. A payout with unresolved dispatch stays pending.

The [wallet worker](web/src/wallet/trade-follow-up.ts) tracks eligible escrows
without an open trade room. Unlock and reconnect rebuild the watch list from
authenticated trades. A missed event triggers a fresh read after the 48-hour
renewal window opens, with backoff on unchanged state. An unlocked worker
verifies replacement locks before signing the next free renewal. A timer
cannot authorize a spend. A selected payout or fee still requires review.

When an exact escrow renewal requires a fee, a permitted trader can review a
paid batch. The trader approves one separate wallet input, the exact fee, and
change back to that input's wallet script. The batch preserves all three
escrow contributions. The encrypted command retains the sponsor before
disclosure, and the coordinator reserves the input under the same advisory
lock used for marketplace dispatch. A durable refusal before registration
releases the fee input. A started registration keeps its original inputs
reserved until the provider outcome is reconciled. For a missing registration
reply, the arbiter review shows the original Ark intent proof transaction ID
for provider reconciliation if automatic recovery cannot finish. Free renewals
use the existing fee check and batch receipt.

Opening a unilateral exit never starts a renewal. Under the trade row lock,
`exitRenewalReady` checks whether the signed approval covers the current locks.
An unused free approval allows the invitation. A pending registration blocks it.
A current paid approval must have a recorded stop before the invitation can proceed.
For a retained approval covering
replaced locks, the signed replacement proof and the completed receipt for that
approval must agree on the commitment and replacement transaction. A stale
review can retry the same invitation after refreshing the trade.

The wallet builds one fee plan for the Bitcoin payout and its unconfirmed ancestors
in `web/src/wallet/bitcoin-exit-funding.ts`. Each shared parent appears once.
The wallet and coordinator cap the combined ancestor and payout fees at 100,000 sats.
The executor funds these fees separately from the awards.
The first payment funds the chain through change from each signed fee child.
Before showing the review, the wallet checkpoints one immutable plan containing
the payout, ancestor fee budget, ordered child IDs and standalone roots. Approval
binds the trader's separately saved signature to the digest of that entire plan.
On restore, the wallet checks each saved child against its original parent,
escrow outpoint, recovery package, fee rate and budget before reusing its change.
Status observations last only for one review. Execution checks live spendability.

### Offer availability and management

The [maker action projection](web/src/trade/offer-actions.ts) uses the recorded
trade details, actor, current time and pending work to decide which actions to
show. An expired offer with a retired provider key still permits withdrawal.
Renewal requires a current key. While an availability command is uncertain,
the maker can retry that saved command. The web and terminal clients use the
same saved action and expected revision even when the offer has advanced.
Under the offer lock the wallet checks that a reviewed retry still exists
before sending it. The trade room checks the selected
terms and eligibility again before requesting a renewal quote. The wallet
independently verifies each command before signing.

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
listing, matching and resuming (including while paused) without unlocking the bond.
At the later [maker timeout](#funding-deadline-and-returns), the monitor can
return the full unmatched deposit to the maker while it remains spendable on Ark.
An expired or swept deposit can instead require a maker-signed batch withdrawal.
An uncertain submission remains reserved until the provider resolves it.

An expired offer can be withdrawn, or renewed in one spend if the deposit
still covers the new quote and listing lifetime. The maker signs a new
generation and an exact transfer of the old deposit. The coordinator archives
the old terms for any outstanding taker returns. It withholds the maker's
checkpoint signature until registration, saves the completed checkpoint and
publishes only after independently observing the replacement output. The
signed draft is the maker's authorization for this transfer. On restart the
wallet derives the new key, checks the maker's signature and releases only
the prior publication's sale reserve. Renewing after a withdrawal requires
a new deposit approval.

### Wallet-funded Ark escrow

The [Arkade contract sources](contracts/) define the spending branches for the
publication bond and paired escrow. [The build script](scripts/compile-contracts.mjs)
uses `@arkade-os/compiler` to generate matching [wallet](web/src/wallet/contracts.gen.ts)
and [coordinator](server/internal/market/contracts.gen.go) script constructors.
It also generates the local checks for [ordinary and renewed release](#release-after-payment).
`npm run check:contracts` checks the generated files against those sources.

The wallet derives each trader's escrow key from the trade ID and funding generation.
Once paired, two VTXOs hold three contributions. The buyer's output holds their
deposit. The seller's output holds their deposit and the principal. Both use the
same [escrow script](contracts/Escrow.ark), so the wallet and coordinator also
verify the exact outpoints, amounts and signed terms.

| Output | Ark spend | Bitcoin spend after the relative exit delay |
| --- | --- | --- |
| Unpaired [maker deposit](contracts/Offer.ark) | Maker, arbiter and provider. With [automatic pairing](api/signing.md#automatic-maker-pairing), the arbiter and provider can also execute the approved move. | Maker and arbiter |
| Each paired escrow output | Provider plus any two of buyer, seller and arbiter | Any two of buyer, seller and arbiter |

The maker deposit also has an [absolute timeout](#funding-deadline-and-returns).
Paired escrow has no such branch. The scripts enforce signatures and time locks.
The wallet and coordinator enforce the payout amounts, recipients and fees.

The main Wallet handles Bitcoin transfers and supported Lightning swaps.
The marketplace funds and settles trades in Ark from that wallet. Publication locks the
maximum-based maker bond after mandatory standing admission. A buyer-taker funds the
selected-amount bond. A seller-taker funds the bond and principal in one output
while the maker may be offline. Preparation leaves the listing visible and
open to other takers. Take admission saves the signed Match
command and recovery reference in PostgreSQL before the wallet funds. Funding finalization
wakes a coordinator worker. The worker also retries on a timer and resumes after restart,
so the taker can disconnect once funding completes.

The SDK sends signed checkpoints with an approved publish or take after
the wallet journals the exact inputs. A maker includes both
[signed commands](api/signing.md) so the coordinator can observe the deposit
and publish even after a disconnect. The coordinator receives the authorized
transaction when it checks the reservation. A dishonest coordinator could
report a refusal and still submit that exact deposit without listing the
offer. It cannot change the approved outputs. For
automatic pairing the coordinator can do the same with a verified offline
permit. [arkd](https://github.com/arkade-os/arkd/blob/v0.9.29/internal/core/application/service.go#L1468-L1514)
can finalize these transactions during submission. This gives the operator
the checkpoint signatures before it returns the signed successor. If it
withholds that transaction and confirms the checkpoints on Bitcoin, its
delayed reclaim can cover the full selected inputs, including change.
The two-step path remains in place for payouts, returns and manual pairing.

The wallet matches every signature to the saved checkpoint, key and leaf.
An operator-only receipt follows normal finalization. A complete receipt
creates an observation-only journal entry before the output read. If the
wallet closed before the reply, it can recover the operator signatures from
the index and verify every output against the saved transaction. This
recovery never submits the transaction or unlocks inputs on a missing reply.

For delayed publication, take, pairing and payout observations the coordinator
temporarily shares a [bounded Ark subscription](server/internal/httpapi/observation_stream.go)
across pending operations. Only a matching transaction ID and admitted escrow
script can wake a check. The wallet can also start exact output verification
from its existing stream during a funding or payout finalization. It rechecks
after the reply if the early read failed or returned incomplete results. Neither
side treats a notification as proof of completion.

The coordinator observes the exact
contribution and commits one winner under the offer lock (`arket.take-observation.v1`),
while losing takes recover their full contribution independently (`takeReturnTemplate`).
For takes signed with `returnIfOutbid`, the existing pending observation job
can dispatch the exact return while the wallet is closed. It retains the
authorization and preparation across restarts and waits for Ark observation.
The losing taker's signed return always spends that taker's single output, even
after the winner has funded the trade. A restored wallet checks the original
funding before requesting a return. The wallet uses the latest decision for the
saved take, including a return authorized during funding reconciliation. It keeps
the take pending until it observes the exact Ark payout or verifies both the
original inputs and the returned output against the same batch commitment.
Transient failures retry after two seconds
with increasing delays up to one minute per saved request.
The same lock permits the signed return when the exact observed contribution can
still be returned but its lifetime can no longer cover a match. Offers without signed
funding terms cannot accept a match.

A buyer-maker's signed `autoPairBuyer` lets their unlocked wallet pair the
deposit at its original value after verifying the winning take. A seller-maker
pairs the deposit and funds the principal in one transaction. The coordinator
checks the deposit and selected wallet inputs before co-signing. The wallet verifies the
selected coins and the writer lease before signing. It saves the co-signed
transaction for observation without scheduling a second submission.
The wallet journal remembers the last verified seller pairing by a digest of
the full request and payment, including signatures and consent.
The wallet also keeps small, in-memory sets of successful signature and
escrow script comparisons. They contain only digests of the exact inputs.
Reading the same offer again still checks the amounts, deadlines, applicable
operator and current transaction state.

The buyer checks the maker's signed receipt and can sign locally while observing
the outputs. Saving or sending approval requires verified locks and a current
wallet session. Seller messages can reach the buyer once payment opens.
The buyer's wallet verifies both escrow outputs and approves the exact
payout before prompting the buyer to send fiat.

**Automatic pairing** is a separate, optional publication approval for
buyers. The app selects it for eligible deposits unless the buyer chooses
**Advanced → Manual pairing**. The approved deposit moves at match even
with the wallet closed.

**Joint funding** can cover automatic buy offers and fixed sales. When
both traders sign `readyOnJoint` and one transaction funds both outputs,
the taker includes a zero-fee
renewal approval. The coordinator verifies the outputs and records a
single `funded` match. The seller can send instructions immediately.
Cancellation then needs both traders and the seller has no automatic
claim for a missed buyer approval. Separate funding and older offers
keep the approval deadline and the paired penalty where authorized.

On return the buyer’s wallet checks the outputs and attaches the exact
payout through `replace_payout` before prompting payment. The initial
renewal grant authorizes no release. If the buyer already reported
payment, the wallet can still attach the missing initial payout.
[Signing and recovery rules](api/signing.md#automatic-maker-pairing).

**Automatic funding** is the app default for an eligible new fixed sale.
The seller approves a limit at publication or chooses **Advanced → Manual
funding**. Sell offers with a range use manual funding. The CLI, MCP and
API require explicit approval for either automatic mode.

The sale output stays spendable. The wallet prefers independent funds,
then an eligible sale output it already owns. Otherwise it can publish
with only the deposit and use `activate_sale` after a top-up. Each permit
binds both checkpoints and the terms of one offer. A joint sale requires the
original publication’s sale output and matching `salePermit`. Shared and
later sale inputs require separate pairing. A stale sale can switch to
separate funding only after a terminal refusal of the exact signed attempt.
For a shared output
the wallet signs with both independently derived keys. The private grant
links those offers to the coordinator. Public listings omit that link.

The coordinator checks both deposits and the sale input in one read.
The first eligible match to reserve the input wins. A second match can
still proceed manually before its own deadline. An ambiguous submission
keeps the reservation. The unlocked wallet can prepare another approved
listing after independently verifying a sibling fill and the maker’s
previous consent. Spending the sale funds elsewhere never triggers this.

The [program](contracts/OfflinePairing.ark) constrains the provider's
signature. The arbiter and Ark operator acting together could bypass
its checks on the approved outputs. The ordinary escrow, payment,
release and dispute rules remain unchanged. See the [signed fields
and recovery proof](api/signing.md#automatic-maker-pairing).

#### Funding deadline and returns

The coordinator includes maker funding-window choices and defaults in the existing wallet-network configuration. The offer wizard and worker use that policy for new drafts, and draft admission checks the selected duration. The fastest category in a mixed offer sets the funding choices. By default instant methods allow 2, 2.5 or 3 hours (default 2.5). Regular and slow methods each allow 2–8 whole hours (default 3). Matching fixes `fundingDeadline = matchedAt + fundingWindow`. Both traders can write at match. Seller messages stay pending until the payment window opens.

A take that still requires buyer approval for readiness can include a [detached approval](api/signing.md#early-cancellation-and-independent-returns)
for the exact full return if the maker misses pairing or the buyer misses approval after delegated pairing. The escrow monitor
can submit it at `matchedAt + fundingWindow` even while both wallets are
offline. A stale revision or pending pairing prevents this timeout claim.
A maker's signed early cancellation can also commit the taker's exact
return when their signed match includes `returnIfCancelled`. This uses
only the unchanged taker output, even after the maker has paired.
The [publication script](contracts/Offer.ark) uses a separate, potentially later
timeout at `latestMatchAt + fundingWindow`, fixed before the maker funds.
Once that time lock matures, the arbitrator and Ark provider can jointly spend
the unpaired deposit without another maker signature. The coordinator checks
the signed terms to distinguish an unmatched return from a timeout penalty.

The [trade review](web/src/trade/signing.ts) captures the taker's return plan.
Its summary and diagram use that same plan. Only the taker's contribution
appears in the immediate payout. The maker's deposit settles separately
after its timeout. When funding closure becomes available, a voluntary
cancellation review expires even at the same trade revision. The room checks
at confirmation and after wallet preparation. The wallet checks again before
signing a new command. Retries of a signed command keep its exact bytes.

The taker's signed claim races pairing under the trade lock. A successful claim
reserves the original publication outpoint and commits the penalty transaction
alongside the independent taker return. The background worker recovers pending
operator replies by exact transaction ID and saves the verified final checkpoint
before dispatch. Both legs must be observed before the trade becomes refunded.

Once `pair_bond` commits, the coordinator immediately schedules the approved
transaction. Two workers share a bounded queue of trade IDs. They reload the
saved approval, verify it and acquire the same input and operation locks as
the [escrow monitor](server/internal/httpapi/pairing_recovery.go). A restart,
an interrupted call or a full queue leaves the transaction eligible for a
monitor sweep after 30 seconds. Neither the match nor a wallet preference
authorizes dispatch on its own.

Before submission the coordinator checks for the exact output, a pending
transaction and fresh evidence that each original input is spendable.
It verifies the returned transaction and checkpoints
and retains just the operator signatures in approved input order. A private
maker detail read carries those signatures so the maker can verify the
local transaction and checkpoints even if the indexer omits signatures.
The wallet independently checks the outputs. Public listings and peer views
never include this evidence.

The taker waits up to two seconds for the pairing update before requesting
an observation. A newer paired state or the funding deadline ends the wait.
Before cutoff a taker check can finish an existing pending transaction at
Ark, but cannot initiate submission. At cutoff the taker can resume the
same approved operation.
Acknowledged finalizations awaiting indexing only need observation.
A lost finalization reply still requires exact
output observation. The private update identifies the maker whose signed
operation completed. The buyer must still authorize the payout before the
payment clock starts on this separate funding path.

If a seller spends a required wallet input elsewhere, the signed pairing can
become impossible. After the deadline, the taker's completion request can
restore the original timeout option only if the paired output is absent, Ark
reports no pending pairing, the original deposit is intact and the input has
settled in a batch or funded another observed Ark transaction. The coordinator
retires that operation's reservations and maker receipt in the same transaction.
The taker still signs a separate return. A failed lookup leaves the pairing intact.

The [signed penalty schedule](server/internal/market/terms.go) also applies to
voluntary early cancellation by the maker. A partial fill scales the deposit
by the accepted fraction of the maximum fiat amount before applying the penalty.
The calculation keeps both penalty shares and any maker change spendable.
By default the platform receives half the penalty rounded down and the taker
receives the remainder. Unused collateral returns to the maker.

The [escrow monitor](server/internal/httpapi/arbiter.go) also resumes approved
batch withdrawals of swept publication deposits and signed early-cancellation
returns while the wallet is offline. A wallet retry uses the same registration
receipt. The coordinator verifies the retired inputs and exact wallet output
before recording a return.

### Payment and confirmation window

Both traders sign one ordered list of payment options, with the method and duration together. The first option sets the listing default and the independent `trade_window` in the row and match proof. Only the taker signs a selection. That option sets the payment deadline once funding is ready. Public listings and Telegram derive their method names from the ordered options. The coordinator configures categories and payment, chat and funding windows in the `payment` section of `ARKET_MARKET_CONFIG_FILE`. Regular SEPA has a 48-hour minimum measured in elapsed time. SWIFT uses a configured route for the selected currency. Set `swift_profiles` to a JSON array with `currency`, a public `route` label, and `hours` from 24 to 168, with one profile per currency.

Publication checks budget for the funding time, the longest payment or chat
window across all offered methods, and 102 hours of escrow reserve by default.
Take checks use the longer of the two windows for the selected method. An operator
can set `escrow_reserve_hours` from 102 to 720 whole hours for new offers. The maker and
taker must both sign the exact reserve in seconds, including the default.
An existing offer keeps that value if the operator changes the settings. The maker also
budgets for the public listing. At payment readiness the coordinator independently
observes both outputs and records their earliest expiry. The wallet evaluates eligible inputs and reviewable timing changes in
`web/src/wallet/contribution-coverage.ts` before funding and again with fresh inputs
and time after renewal. If ordinary wallet funds are short on lifetime, automatic maintenance can refresh eligible
inputs at zero cost during the approved funding action. Readiness requires
enough observed lifetime to reach the later deadline plus the reserve.

A verified joint match under the new terms starts both clocks at match.
Otherwise, the verified buyer payout starts them. The `arket.timing.v3` proof
binds the selected method, payment window, readiness time and payment deadline.
The chat deadline follows the payment deadline unless both traders signed
`chatSeconds` for that method. A cancellation request preserves the previous
state’s chat permissions and deadline. The row lock rejects new chat writes when the
chat deadline arrives. The room and CLI use the same trade guidance for
both clocks. They suggest exchanging payment instructions only while chat
is writable and the payment window is open. The buyer can still report a
payment already sent and the seller can release after confirming receipt.
The wallet and coordinator independently validate commands. The coordinator
flags unresolved trades and shares the alert privately. Dispute review can
continue, and renewal during a dispute keeps using the existing scoped
authorization.

### Release after payment

Both release paths use the same compiled transaction checks for the escrow inputs,
recipients, fees and anchor. With a buyer-signed payout for the current inputs, the seller signs a compact
`release` command containing the Ark transaction ID (`operation`) and `payoutDigest`. The digest
binds the ordered transaction IDs for the payout, its checkpoints and the pending
lookup proof. Transaction IDs omit signing metadata, so both sides also check
the previous outputs, Taproot leaves and signature flags. Pending lookup and
batch registration proofs require `SIGHASH_ALL` on every input.
The coordinator reuses the saved payout. The wallet verifies the
seller's consent and the exact transaction before adding spending signatures.
The buyer, seller and Ark provider sign this spend.

Renewal replaces the inputs, so the buyer's original spending signatures no
longer apply. Before reporting payment the buyer's wallet can sign the same
payout for the new inputs. The signed `paid` report always authorizes the
same amounts and recipient keys after renewal. When there is no current buyer-signed payout,
the seller submits the exact replacement proposal and the matching
`renewedRelease` digest. The wallet and coordinator verify the buyer's report
and trace each signed renewal back to the original two outputs. Both approvals
bind the compiled [settlement policy](contracts/Release.ark) hash.
Arket checks the actual proposal against that policy before co-signing.
The Ark provider sees an ordinary spend. This policy adds no Taproot branch.
The existing seller, arbitrator and provider branch then allows release without
a second buyer session. The seller still confirms receipt and signs the spend.
The signed release policy fixes the allocation for this flow. The underlying
signature branch also supports a separately authorized dispute payout.
See [the release checks](server/internal/market/renewed_release.go)
and [the wallet's verification](web/src/trade/model.ts).

### Standing passes

Standing concurrency uses a temporary `standing_window` (`server/internal/market/standing_window.go`,
`server/internal/store/standing_window.go`, `web/src/wallet/standing-window.ts`). One
window shares an account's admitted standing (`New` or blind-signed RFC 9474 RSABSSA pass)
across overlapping trades without an account-wide identifier or parallel passes.
Each verified completion adds one point, forfeiture resets the score to zero and neutral
outcomes preserve it. The signed pass proves up to Veteran at ten points. The coordinator
reports additional points earned in the current window and whether a forfeiture occurred.
The wallet carries the running total in its encrypted checkpoint. It never presents the
extra points to a new window. Closing checks the observed revision so a late outcome
cannot be missed when the tier stays the same.

Each funding operation has its own standing record. Only one operation per
trade and participant can remain open. Authorizing a losing take’s return
closes its record without changing the count. If the maker resumes the offer,
the same taker can approve a fresh deposit after the wallet verifies the refund.

The outbox retries failed claims until the wallet saves the exact closing request.
An immediate relisting shares the withdrawal's in-flight request. Each listing
generation closes separately, even when the offer ID remains the same.
The standing window then owns a limit of five automatic retries for that request
in a wallet session. The worker schedules the timers. Refreshing the displayed
tier never resets the limit. Explicit retry or reopening can resume the saved claim.

Other traders see only the standing tier and distinct trade personas.

### Sufficient confirmation and background progress

| Evidence | Permitted progress |
| --- | --- |
| Exact signed coordinator command/storage receipt, through any configured service relay | Continue that accepted command's next step, subject to its existing financial checks. Other service routes and backup replicas do not gate it. |
| Verified complete copy of a specific encrypted record on one backup relay | Record that replica's success immediately and continue copying to the others. This proves neither command acceptance nor completeness of the account's history. |
| Relay ACK for a request or one chunk | Delivery progress only. No match, spending authority, complete-backup label or settlement claim. |
| Exact provider/indexer outcome | Advance funding/settlement according to the existing operation policy. |

Dispute preparation, exit fee sponsorship and saved sweeps use
`checkpointRecovery` in `web/src/wallet/recovery-store.ts`. It requires fresh
acknowledgement and exact readback from every selected relay. One IndexedDB
transaction checks the wallet session and event ID before clearing the pending
flag on the current row. A late acknowledgement cannot replace a newer record
or erase concurrent replica and dispatch metadata. The session must still be
active after the commit before the caller can proceed.

`RecoveryReplicas.replicate` (`web/src/wallet/recovery.ts`) reports each complete verified
`arket.recovery.v2` (kind `78`) bundle to `RecoveryOutbox` (`web/src/wallet/recovery-outbox.ts`),
and `retainRecoveryReplica` (`web/src/wallet/recovery-store.ts`) atomically merges that
route's metadata before slower routes finish. After a background acknowledgement timeout,
the next retry checks the original event IDs on that relay first, committing a complete
readback or resending only missing parts. The outbox projects copying, pending backoff,
completed queue, empty and unknown status from native counts and the four-record pending
page without payload scans or polling.

New accounts use the coordinator deployment routes as their recovery defaults when at
least two are configured. The [recovery locations module](web/src/wallet/recovery-locations.ts)
owns the active reader, journal and outbox for the wallet session. An archive
audit pauses the outbox. Until the verified locations are saved, a failure
resumes the original set with its pending copies. Once saved, the new locations and journal stay
active even if restoring Lightning records fails. The failed audit still
leaves recovery unverified.

`ExitCollector` (`web/src/wallet/exit-collector.ts`) gathers and authenticates signed exit
graphs in bounded batches. Actual Bitcoin recovery (`web/src/wallet/bitcoin-recovery.ts`,
`web/src/wallet/boarding-recovery.ts`) enforces strict backup barriers, ancestry/script VM
verification, maturity and fee consent:

| Recovery material | What it permits |
| --- | --- |
| Ordinary owned output | Verified signed ancestors and owned CSV sweep after maturity/spend/fee checks |
| Boarding input | Exact SDK deposit and HD signing descriptor, current intent and escrow lock checks, verified backups and explicit signed CSV recovery |
| Escrow still locked | Unroll signed ancestors preserving the original contract; no automatic principal refund |
| Conditional Lightning | Exact saved claim/refund or combined-fragment package, with secret/deadline and all CSV checks |
| Unpublished root | Publish only complete authorized signed material; missing signatures block execution |

### Bitcoin dispute payouts and swept escrow

- **Bitcoin dispute packages.** The operator opens recovery for a particular ruling.
  The selected trader approves the network fees. The wallet verifies and checkpoints
  the signed `arket.bitcoin-dispute.v1` package and the ruling before handing off
  the exact transaction groups to the coordinator. The coordinator persists the
  handoff and reports progress until it observes settlement. The wallet can resume
  an interrupted handoff using its encrypted backup. The shared Go `txscript` verifier
  (`server/internal/bitcoin`, compiled to WASM via TinyGo for the worker) checks the
  transaction graph and fee children.
  `-isolated-bitcoin-disputes` selects isolated relay routes for a dedicated loopback
  Mutinynet acceptance runtime (`server/internal/httpapi/bitcoin.go`). Moreover, the
  provider's checkpoint reclaim branch has its own CSV clock once its source confirms,
  which VTXO expiry and the marketplace payment window do not extend.
  The independent Bitcoin fixture in `web/test/bitcoin-dispute-fixture.ts`
  checks the verified ancestor inputs when the payout is absent. It reports a
  confirmed ancestor conflict only after checking the spender's transaction ID
  and exact prevout.
- **Swept escrow.** A recoverable, unspent contribution can use a participant-authorized
  batch. The coordinator resumes from its durable registration and signing receipts.
  With a missing registration ID, bounded queue permissions can clear a stale
  request before signing shares leave. Wallet restore keeps uncertain inputs reserved.

## Responsiveness and performance

Read-only observation and history never occupy the financial queue.
An unlocked Market and its listing share a currency read for at most 30 seconds
and never past the take cutoff. Manual refresh, offer renewal and returning from
Receive request a new quote. A shortfall opens Receive with the difference
from spendable funds. Partial credits reduce the suggested amount. The page
keeps the [funding request](web/src/trade/funding-request.ts) through the
fresh quote. Leaving the room or changing the wallet session, persona, trade
revision, terms, chosen amount or payment method clears the request. Review
opens only if spendable funds still cover the new quote. The listing stays
available to others. Spending requires explicit approval and independent
wallet verification.

The [funding review](web/src/trade/signing.ts) checks whether the action is
still available when entering review, confirming and returning from wallet
preparation. A draft can expire without a revision change. Expiry closes a new
publication while leaving an existing funding reservation available for recovery.

`web/src/trade/market-reads.ts` coalesces in-flight reads and checks room revisions
and notification event sequences independently. `web/src/trade/owned-trades.ts`
accepts complete authenticated action replies directly into the projection.
`web/src/wallet/trade-follow-up.ts`
tracks recovery-context and standing completion separately in a 256-trade finished
progress ring (never evicting unfinished work) and reuses the outbox retry timer so busy
publication drains cannot restart failed preparation before its backoff expires.

The [trade room projection](web/src/trade/room-view.ts) reconciles local commands
and per-trade wallet feedback with the latest trade details. It uses the resulting
progress for sync and funding review, then projects chat hints and action controls.
A seller can write pending messages while waiting for buyer approval. A signed payment report
supersedes a late locking message. Release requires an exact payout or
a verified renewal in addition to the report. The wallet
still verifies consent independently. `scripts/check-boundaries.mjs` keeps the
projection independent of React and wallet execution.

Home and Activity share one mounted `WalletActivity` reader (`web/src/wallet/WalletActivity.tsx`)
and its retained pages: Home uses the reader for its observed-payment confirmation splash
without rendering an activity list (displaying up to five trades in progress from the
market observer), while Activity renders the history and payment rows. Withdrawal display
(`web/src/wallet/withdrawal.ts`) decodes each unchanged intent proof once and persists
verified chain observations atomically as metadata in the native intent repository without
overwriting SDK lifecycle fields.

[Activity](web/src/wallet/activity.ts) uses the IDs retained by the browser to
update or remove loaded rows and find gaps after a refresh. CLI history has no
retained rows. For that read the worker excludes transfers covered by verified
trades before selecting up to 51 older wallet rows. Activity merges these with
the trade rows using the same cursor order and returns up to 50 entries. Only
an extra entry earns a continuation cursor, even when the final page is full.

The optional `?diagnostics=1` recorder (`web/src/diagnostics/client.tsx`,
`web/src/diagnostics/recorder.ts`, `web/src/diagnostics/worker.ts`) captures bounded
metadata counters and windows in memory with zero diagnostic storage transactions.

## Packaging and references

`scripts/package.sh` builds a relocatable bundle containing the normal UI, coordinator
binary (`bin/arket`), verifier assets and notices. The relay and PostgreSQL run
as separate prerequisites. Keys, accounts and databases stay outside the bundle. Entry HTML and the unhashed verifier revalidate; hashed
assets are immutable across deployments and served with precompressed Brotli/gzip sidecars
by the browser build (`web/compress.ts`). Native builds omit these sidecars.
The page and its module workers share content-hashed chunks so the browser can
reuse the SDK across isolated execution contexts. Wallet setup loads before
the market, payment forms and recovery views.
