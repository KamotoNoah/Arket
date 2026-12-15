# Nostr and coordinator authority

The [system map](system-map.md) identifies the services involved in a trade. The
[escrow guide](../CONTRACTS.md) explains who can spend the funds.

Arket uses Nostr for its coordinator/arbitrator channel and encrypted recovery
delivery. It also uses NIP-44 encryption for chat and dispute evidence.
The coordinator checks market commands and commits them in PostgreSQL. The Ark provider handles online settlement.

## 1. The different Nostr uses

| Use | Sender and recipient | What is carried | Who decides acceptance |
| --- | --- | --- | --- |
| Marketplace service channel | Browser worker or operator tab ↔ combined Go service | Configuration, rates, offers, trade commands, reads, scoped writer requests and operator actions | Typed Go handlers, actor signatures, policy and SQL receipts |
| Change hints | Go service → authorized browser session | Encrypted indication that committed state may have changed | Client reads/merges the authenticated state; a hint is not a financial instruction |
| Trade chat | One trader → other trader, through the service | Signed command containing independently encrypted chat | Participant signatures, chat admission policy and peer decryption |
| Dispute evidence | Trader → arbitrator, through the service | Encrypted statement and optional complete frozen chat openings | Arbitrator decrypts and verifies against the signed case |
| Recovery replicas | Wallet → its configured backup relays | Self-encrypted recovery records and bounded parts | Wallet recovery key, record authentication and reconciliation |
| Dispute-package delivery | Arbitrator's browser → recipient's trade key | Encrypted, signed Bitcoin dispute/recovery package | The same package verifier used by file import |

There is one configured coordinator/arbitrator. Arket does not discover
interchangeable operators, federate market databases or submit public DVM jobs.
The Nostr channel is an application protocol with a known service identity.

Source: [service.ts](../web/src/service.ts),
[tradeCipher](../web/src/wallet/trade.ts),
[dispute evidence](../web/src/wallet/dispute.ts),
[recovery.ts](../web/src/wallet/recovery.ts),
[relay-delivery.ts](../web/src/wallet/relay-delivery.ts).

## 2. Authority does not require a separate HTTP check

"PostgreSQL is authoritative" means the coordinator commits the accepted
market state there. It decides which taker won a match, which command receipt
already exists, which revision is current and which device owns scoped
execution authority.

The browser does not connect to PostgreSQL or call a separate HTTP endpoint
to prove that authority. It sends a Nostr request to the configured service
and verifies the authenticated reply.

1. **Service identity.** The encrypted response's signed seal must match the
   configured service public key. Response binding checks tie it to the exact
   request, network, operation, recipient and session.
2. **Market authority.** The Go service checks the participant's independent
   signed command, applicable policy, current revision and SQL state.
3. **Financial outcome.** Wallet and coordinator checks establish the actual
   Ark outputs or, for a Bitcoin path, the required chain evidence.

A valid service signature proves provenance and integrity. It does not prove
the database is honest, a bank paid, or a Bitcoin transaction confirmed.
Participants still verify the signed terms and transaction details that apply
to their actions. There is no public consensus over the coordinator database.

### Where HTTP still exists

The browser initially loads the application and fetches same-origin
`/service.json`. That file supplies the network, service public key and relay
routes. A relative `/relay` route becomes same-origin WS or WSS. Recovery configuration
uses the same explicit route convention and saves absolute URLs. Set `ARKET_SERVICE_RELAYS` in the deployment’s `.env`. With two or three routes the wallet uses the same list for backups by default. A single route enables coordinator traffic only by default. The owned relay runs as the separate
stock `strfry` process. Public hosting can proxy directly to it so backups remain
available when the coordinator is offline.

The configured key is therefore rooted in the trusted application/bootstrap
deployment. Nostr signatures cannot rescue a maliciously replaced application
that supplies a different key. Remote hosting needs the expected origin and
HTTPS protection.

After bootstrap, market commands and reads use Nostr. The old application
HTTP/SSE routes are removed. Static assets, bootstrap and operational routes
still use HTTP, and SDK/provider traffic has its own transports.

The Go service can run elsewhere from the web host. To connect it, the trusted
bootstrap must name its correct key and reachable relays; configuration,
session checks and browser connection policy must agree. Merely connecting to
an arbitrary relay does not choose a new market authority.

Source: [fetchServiceConnection](../web/src/service.ts),
[Go channel](../server/internal/httpapi/channel.go),
[SQL trade owner](../server/internal/store/trade.go),
[canonical signed bytes](../api/signing.md).

## 3. One request, end to end

Consider the seller approving release.

### Prepare and authorize

The wallet validates the exact payout and signs the seller's market command.
That command includes a unique command ID, actor, trade, expected revision,
action, network/coordinator domain and exact payload bytes.

The financial owner retains the necessary authorization and attempt before
disclosure. It does not rely on the UI remembering the click.

The channel creates a request with protocol `arket.service.v1`, service key,
operation, request ID, payload digest, reply key, expiry and session binding.
The transport request ID and the durable market command ID serve different
purposes. A new connection is not permission to generate a new financial action.

### Encrypt and route

NIP-44 provides encryption between the sender and recipient keys.
NIP-59 supplies the nested gift-wrap structure:

```text
outer event, kind 1059
  signed by a fresh wrapping key
  public recipient routing tag
  encrypted contents
      |
      v
seal, kind 13
  signed by the actual channel sender
  encrypted contents
      |
      v
application rumor, kind 58724
  one bounded part of the service request or response
```

The rumor is an unsigned inner event. Its authenticated seal carries the
sender identity. Arket uses the pinned library constructors and verifies the
seal author explicitly.

Large messages are split into bounded parts. The receiver groups authenticated
parts, checks their indexes and digest, and only admits a complete message.
Conflicting parts, excessive sizes and expired requests are refused. Partial
responses can continue across exact retries. The client retains protected signed seals
for a valid attempt and creates fresh outer gift wraps when publication retries. New
channel keys or expired attempts first reconcile the original signed command receipt;
an unavailable receipt read cannot authorize a replacement attempt. Indexed reply
positions let recovery fetch missing chunks without scanning duplicate generations.
A freshly prepared attempt is saved and sent directly; saving does not mark it as a
retry. Only uncertain/reopened transmission invokes the historical-reply search.
The original signed command remains the retry authority. The coordinator channel
checks whether a saved attempt fits the current reply key, session, expiry and
command. The trader and arbitrator use that same check and commit any new
attempt to their own command record before the channel sends it.
The command store checks that the originating session is current after IndexedDB
opens and before admitting every write. A session that closes during that wait
leaves the retained attempt available for receipt lookup after reopening.

### Check, execute and commit

The Go service decrypts the request, validates the envelope and checks the
session. A session is bound to the channel key through a signed challenge.
Each trade persona grants access separately. Possessing a copied session
token or publishing a Nostr event is not sufficient market authority. The worker channel
shares authentication and persona grants between display and financial calls; a token
change allows one reauthorized private-read retry. Mutations keep receipt-first recovery
and their original signed command.

Trade updates come from the coordinator's committed event rows. The browser uses
the encrypted Nostr `changes` call for live cursor reads and participant history.
Original event audiences and current persona grants control visibility. The
wallet retains read positions on this device in encrypted settings.
The wallet also derives local deadline reminders from its private trade views.
These reminders never create relay messages or advance a read position.
[Event query](../server/internal/store/store.go)
· [Market observer](../web/src/trade/useMarket.ts)
· [Updates panel](../web/src/trade/TradeUpdates.tsx)

Fresh account restoration reads bounded authenticated coordinator archive pages. Their
account, network, authority, retained head and completion bind the admission boundary.
The final SQL snapshot checks retained financial-command, contribution and writer
coverage, including a legitimate empty account. Relay authentication alone cannot prove
completeness. Backup-check status stays separate from spending admission.

The typed handler validates the seller's market signature and exact terms.
SQL revision and locking rules serialize the accepted transition and receipt.
A repeated accepted command returns its saved result rather than applying the
effect twice. Reusing an identity with conflicting bytes is not an exact retry.

If a saved financial phase must reach the Ark provider, scoped writer
validation and the exact encrypted recovery receipt apply before dispatch.
The service forwards the approved SDK transaction bytes; it never obtains
the trader's wallet seed.

### Return and observe

The service encrypts its reply to the caller's channel key and signs the seal
with its service key. The browser validates the sender and full request
binding, then applies the result through the existing operation owner.

Provider submission, finalization and actual payout observation remain
distinct steps. A relay's `OK`, a valid Nostr seal or an accepted `release`
receipt is not enough to label the payout complete.

Source: [TypeScript transport](../web/src/service.ts),
[Go envelope and dispatch](../server/internal/httpapi/channel_transport.go),
[market commands](../server/internal/httpapi/trade.go),
[financial dispatch](../server/internal/httpapi/writer_execution.go).

## 4. Live updates, retries and SQL ownership

After a committed change, the service can send an encrypted hint to an
authorized session. The client uses the existing cursor/read owner to fetch
committed changes when needed. A complete action reply can update the view
directly; it need not trigger a redundant detail read.

Hints can arrive late, repeat or disappear. They are wake-ups, not another
state store. Reconnect and cursor reads recover missed changes. A newer hint
during an in-flight read can require one follow-up.

Multiple relays may carry the same request. Transport deduplication coalesces
active identical requests, but durable SQL receipts still own business
idempotency after reconnects and process restarts. Input reservations and
saved financial phases handle uncertainty beyond the market command itself.

A timeout means the caller lacks a result. It does not establish whether the
request reached the service or whether the provider performed the effect.
That is why exact recovery retains the operation instead of treating every
retry as a fresh payment.

## 5. Chat and dispute evidence have their own encryption

### Chat

The sender encrypts chat with a conversation key derived from the two trade
chat keys. The signed `chat` command carries this ciphertext and a salted
commitment to the plaintext.

The outer service envelope protects transport to the coordinator. The inner
chat encryption protects the message from ordinary coordinator reads.
PostgreSQL stores the signed ciphertext and related metadata; the peer fetches,
verifies and decrypts it.

This is not a public Nostr chat room or a separate direct-message feed.
Chat follows the trade's admission rules. The coordinator still knows the
trade, actors, timing and ciphertext sizes.

### Evidence

Opening a dispute freezes the ordered signed conversation and closes new chat.
A participant submits one statement and chooses to disclose all of that
frozen conversation or none. Selected excerpts do not pass the current policy.

The trader’s wallet encrypts the evidence so the arbitrator can read it. Shared chat text includes the
private salt openings needed to verify each original signed commitment.
The shared chat key itself is not disclosed, because it also protects other
trade material.

Source: [tradeCipher](../web/src/wallet/trade.ts),
[chat commitments and evidence](../web/src/wallet/dispute.ts),
[coordinator chat/evidence transitions](../server/internal/httpapi/trade.go).

## 6. Recovery replicas

The wallet derives a dedicated recovery key from its phrase, separate from
wallet spending and trade chat keys. Recovery records use NIP-44 encryption
to that key and signed events of kind `78`, with a signed `d` tag of
`arket.recovery.v2:<network>:<coordinator>`. Relay queries select that exact tag. Parts append `.part` and are authenticated under the same deployment before assembly.

This is a different format from service gift wraps. Large records use a
manifest and parts. Public tags identify the recovery format and part event
references. The plaintext trade content remains encrypted.

The existing recovery store and outbox save exact event bytes, track pending
publication and retry them on the saved relay routes. A lost acknowledgement
does not require re-encrypting a different event. Existing saved locations
are not silently replaced with newer defaults.

If a background backup write times out, the retry checks that relay for the
exact saved bundle. A complete readback counts as a verified copy. A partial
readback leads to resending only missing events, followed by a complete check.
Explicit checkpoints and service replacement still require acknowledgements.

Unlock uses validated saved routes or the app's advertised configuration. Without either,
local recovery records stay available and remote work waits for configuration. Browser
resume wakes the existing unlocked session once; focus does not start a wallet or replay
a command. Relay-only jitter and backoff remain separate from financial retry authority.
The worker uses a dedicated recovery connection per relay for owner authentication. Service traffic uses the coordinator pool.
Authenticated trade-recipient connections remain isolated.
Pending resume work can check an established route with a bounded empty query. A real
relay response keeps the connection while the coordinator finishes; silence replaces only
that socket. This check grants no financial authority. Cursor catch-up uses available routes,
and delivery resume reads only unfinished groups while preserving admission backoff.
When live coverage returns after a disconnect, those groups catch up again even if an
older history read finished during the gap. The existing owner coalesces that follow-up;
other healthy routes keep their completed history.

Replicas help recover data when the original browser is unavailable. They do
not replace exact local persistence or the coordinator's encrypted operation
archive. They also do not guarantee indefinite public relay retention.

Ordinary wallet payments and new trades do not wait for a separate background
backup-replica acknowledgement. The required coordinator command still needs
a working service route. Explicit Bitcoin execution has its own stronger
signature and recovery barriers.

A phrase can derive the decryption key, but cannot recover a record that no
reachable store retains. An empty response is not proof that no reservation
exists. Custom backup routes also need to be known when restoring.

Source: [recovery formats and replicas](../web/src/wallet/recovery.ts),
[outbox](../web/src/wallet/recovery-outbox.ts),
[local recovery store](../web/src/wallet/recovery-store.ts),
[coordinator recovery](../web/src/wallet/coordinator-recovery.ts).

## 7. Dispute-package delivery

This path transports a signed recovery package from the arbitrator's browser
to a known trade recipient. It does not settle the dispute by itself.

1. The operator prepares the authenticated package for that trade and recipient.
2. The adapter wraps bounded parts with NIP-59. Here the inner rumor kind is
   `14`, the seal is signed by the pinned arbitrator, and the outer event is
   kind `1059`.
3. The operator saves the complete encrypted bundle and original relay route
   atomically before publication.
4. The existing outbox publishes and retries those exact events, including
   after reopening or lost acknowledgements.
5. The recipient worker subscribes using known trade chat keys. It verifies
   the pinned author and the package's trade, generation, ruling, recipient
   and digest against authenticated saved context.
6. File import and relay delivery share one admission path and canonical record.
   Duplicate deliveries coalesce; conflicting packages are refused.
7. Saving the package does not authorize a new signature or broadcast.

Stored context lets a known recipient admit the package even while the
coordinator is unavailable. Missing context or a storage failure keeps the
complete group pending. A definitive verification failure or package conflict
releases the group's assembly. The recipient checks session ownership again
after reading the canonical slot and before writing it.

Catch-up and assembly have explicit event, page and byte budgets. An
unreachable history page or exhausted budget is incomplete delivery, not
successful recovery. Retry uses the existing session and backoff owners.
Locking the wallet closes its receiving subscriptions.

A failed relay retries its own catch-up without rereading healthy replicas.
An EOSE timer does not count as a relay reply. If a relay requires NIP-42
authentication, the worker signs with that recipient's existing trade chat key
on a separate connection and filter. It never authenticates several trades
with one wallet identity; connection/IP metadata can still correlate activity.

Bitcoin execution requires the coordinator operator to open recovery for the current ruling and the eligible trader to select it. See [the contract guide's limits](../CONTRACTS.md#10-what-is-enabled-and-what-remains-limited).

Source: [operator-delivery.ts](../web/src/wallet/operator-delivery.ts),
[relay-delivery.ts](../web/src/wallet/relay-delivery.ts),
[recipient delivery](../web/src/wallet/dispute-deliveries.ts),
[package admission](../web/src/wallet/bitcoin-dispute.ts).

## 8. What does not use the marketplace Nostr channel

| Operation | Actual owner/transport |
| --- | --- |
| Downloading the app and initial service configuration | Browser HTTP/HTTPS |
| Ordinary Ark payment and provider observations | SDK/provider protocol transports |
| Outgoing Lightning payments | The Swap SDK discovers solvers and negotiates the swap independently of the market channel |
| Incoming Lightning invoices and reusable links | The Arkade Money receiver uses the LNURL client |
| Bitcoin transaction/status queries and broadcasting | The selected Bitcoin provider APIs |
| Local vault writes and SDK repositories | Browser IndexedDB and existing storage owners |
| Coordinator transaction/receipt commits | Internal PostgreSQL connection |
| Fiat transfer and confirmation | The external payment method and the humans using it |

Ordinary wallet payments do not require a coordinator lease. Setup may still need service
configuration, and market actions use the coordinator.

## 9. What relays can see and what they can disrupt

Relays see event sizes, arrival times, subscriptions, connection metadata and
public routing tags. Service responses also use an opaque per-part lookup
tag. Recovery manifests expose their part references, and the recovery
author key can link those backup events.

Gift wrapping hides the inner sender and message contents from the relay. The coordinator can still
link authorized actors within a session and see market metadata.

Relays can drop, delay, duplicate or withhold messages. A signature prevents
undetected alteration by a party without the key; it cannot force delivery.
An acknowledgement does not independently prove recipient import, remote database
durability or financial settlement. The [bundled stock strfry runtime](../relay/strfry.json)
acknowledges after its synchronous LMDB commit. Its [write policy](../server/cmd/relay-policy/main.go)
only restricts accepted kinds; SQL still owns market effects.
