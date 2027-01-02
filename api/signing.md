# Arket v1 signed bytes

Ed25519 authenticates a **market persona**. Spending requires separate Bitcoin
signatures. Persona signatures and public keys use lowercase hexadecimal for
64 and 32 bytes respectively. UUIDs use lowercase canonical text. Revisions and
decimal amount strings use at most 18 digits, with no leading zero except `0`.
The current trade policy is `arket-market-v5`. The command domain is

```text
["arket.trade-command.v1",network,coordinator,action,command_id,actor,trade_id,expected_revision,payload]
```

Every entry is a string. `payload` is the exact serialized command body, including
its field order. Encode the outer array as compact JSON using Go `encoding/json` escaping
(lowercase `\u` escapes for `<`, `>`, `&`, U+2028 and U+2029). The command digest is SHA-256 of these UTF-8 bytes. Signatures
bind the current terms, revision and action; funding and settlement add their
independent amount, input, signature and observation checks. The nonfinancial
sample-reservation protocol has no executor or recovery importer.

For a new trade, Arket uses the participant's existing per-trade `payoutKey`
as the internal key for a key-only Taproot `bitcoinAddress` (BIP86). Sign
that address in the participant terms. Keep the descriptor and receiving
index in private recovery records. Renewals preserve the signed destination,
including offers originally signed with the wallet's first receiving address.

Draft and match payloads bind `premiumBps`, an integer Bitcoin-price adjustment in
basis points. Zero or omission means market price. Its range is -9999 to 99900,
independent of the maker's side. Both participants consent to the same value.
The base `rate` remains the coordinator-signed observation; exact conversion uses
`rate × (10000 + premiumBps) / 10000`. The draft stores this value in trade details;
acceptance retains it with the fresh base quote and fixed sats. Recovery checkpoints
retain the premium and both original consents. Trading fees remain separate.

A custom `economics` schedule is present in the trade and both the signed draft and
match payloads. It binds `minSats`, `maxSats`, `depositBps`, `makerFeeBps`, `takerFeeBps`,
`slashBps` and `slashPlatformBps` as integers. Omission on both payloads and the row
denotes the original values 22000, 5000000, 500, 50, 100, 10000 and 5000 respectively.
A new draft must match the coordinator’s advertised schedule. A match must use the
schedule already signed by that offer’s maker. Deposits and individual fees round up
to whole sats. The coordinator receives the sum of the two fees on settlement.

Both the draft and funded take bind `directFunding` to `fundingWindow` in
seconds (7,200–86,400 in increments of 1,800) and any maker approval for
`autoPairBuyer` or `autoPairSellerMaxSats`. The fastest offered payment category
sets the choices at draft creation. The funded take also binds `take` (payer
role, Ark rail, return address and account binding), the single contribution
outpoint and the payer's return signatures. The account binding is the
lowercase SHA-256 digest of this UTF-8 JSON array.

```text
["arket.take-account.v1",account,trade_id,generation]
```

Before funding, the signed recovery envelope binds the same account and take
command digest. Match reads the exact taker output and maker bond. After the
locked revision, coverage and winner/return checks, the coordinator signs the
observation with its BIP340 key in the same transaction that commits the match.
The signed message is the SHA-256 digest of the following UTF-8 JSON array.

```text
["arket.take-observation.v1",command_digest,observed_at,usable_until]
```

The timestamps in the signed array are decimal strings in UTC seconds. The
observation must cover the funding window, the longer of the selected method’s
payment and chat durations, and the signed escrow reserve.
An accepted receipt retains the observation alongside the original take consent.

Operator reads use the `admin` service operation with the same command encoding and BIP340
arbiter authentication as dispute review, action `admin`, a fresh `at` timestamp,
and signed view, search, filters, cursor and optional `trade_id` fields. The `trade`
view returns a read-only financial projection and first timeline page; subsequent
`activity` pages bind the same exact `trade_id`. The dashboard uses the zero UUID and
revision `0`; these read commands cannot serve as rulings or participant approvals.

For channel authentication, a fresh observer key held only in the unlocked worker
signs this separate JSON array:

```text
["arket.session-channel.v1",network,coordinator,nonce,actor,reply_key]
```

The nonce is random, server-issued, valid for two minutes, and consumed once.
Sessions expire after eight hours. The opaque session token is bound to the
authenticated Nostr seal author/reply key and stays in session memory. Encrypted
hints wake committed SQL cursor reads; there is no cookie or SSE transport.

Application replies bind this canonical request digest, with absent session tokens
hashed as the empty string. Exact duplicate envelopes share one transient result.

```text
SHA256(JSON([protocol,network,service,id,operation,payload_digest,reply_key,expires,SHA256(session_token)]))
```

Each trade persona grants that observer access through `authorize` or the
optional `grant` in a take preparation. It signs this separate array with a
new server-issued one-use nonce.

```text
["arket.session-actor.v1",network,coordinator,nonce,session_observer,trade_actor]
```

The signature is bound to both keys. A trade command signature cannot grant session
access, and a grant copied to another observer fails. The account recovery key
and local wallet identifier are never used for session or command authentication.
The coordinator can associate permissions within that browser session; these
grants provide authorization, not network anonymity. Trade persona/chat children
are independently derived from the phrase and canonical trade UUID.

Device coordination uses the `writer` operation with a separate Ed25519 key derived
under `arket.keys.v1` / `<network>:<coordinator>:coordination:0`. Both this coordination key and
the device's Ed25519 key sign the same bytes. The device key is derived from the
unlocked coordination key and a public per-installation salt; reload keeps that
device identity, while fresh storage creates a different device:

```text
["arket.writer.v2",network,coordinator,key,device,command_id,action,expected_fence,operation_id,phase,digest,trade_id,generation,actor]
```

All entries are strings. Keys, transaction IDs and digests use 32-byte lowercase
hexadecimal. Fences are canonical unsigned decimal strings. `status`, `claim`
and `release` require empty operation ID, phase and digest. `dispatch` requires an exact transaction ID and SHA-256 digest, and `submit` or
`finalize` phase. Financial payload digests bind UTF-8 `JSON.stringify` of the
saved request in this exact field order: `{signedArkTx,checkpointTxs}` or
`{arkTxid,finalCheckpointTxs}`. Array order and every PSBT byte are significant.
Both signatures and the domain are verified before SQL or saved-result lookup.
Trade commands also require the participant's signature over these same bytes.
The trade and generation scope the SQL writer identity. All transaction phases,
resumption, cancellation and reconciliation require a trade scope. Account commands
leave these fields empty and cover only `status`, `claim`, `release` and `archive`.
`archive` authenticates account recovery reads without
claiming a writer or granting spending authority. The wallet SDK owns batch
registration, confirmation, signing and cancellation outside the writer protocol.
Mutations save accepted and semantic rejection responses under `(key,command_id)`;
status always reads current state. Neither status nor a saved receipt grants new spending authority.
Only the Nostr `execute` operation accepts `dispatch`. It takes
`{authorization,payload,recovery}` with the signed dispatch command, exact saved
JSON payload string and signed recovery record. The coordinator binds that phase
to the supplied fence atomically. The server verifies its digest,
phase and transaction ID. It then holds the writer handover lock through current
authority checks, SDK transport and exact result persistence, outside any SQL
transaction. Repeating the exact scoped dispatch retrieves the saved result
after checking the current fence. A durable attempt without a result remains
uncertain. Preflight failures stay never started. The separate `receipt` service
operation reads saved marketplace commands.

A maker can include both `funding` and `publish` in one `submit` request
when every checkpoint already carries a signature. The wallet signs the
reservation at the current revision and publication at the next revision.
Both bind the same operation, deposit and standing proof. Only the reservation
carries the offline grant. The coordinator checks admission before dispatch,
but already has the signed deposit at that point. A refusal therefore relies
on the coordinator honoring that decision. The response
binds `recovery` to the reservation and `completionRecovery` to publication.
The coordinator can publish after observing the exact deposit even when
the wallet disconnects. An operator-only checkpoint reply still needs a
separate `finalize`, which reuses the same signed publication.

A payout `finalize` may also carry two separately signed trade commands.
The wallet saves them before sending the request.

- `preparation` is the `prepared` command with its encrypted recovery. Only
  `execute` accepts it. The coordinator verifies the payout and commits the
  exact final checkpoints under the current device fence before calling Ark.
  Pairing, maker withdrawal and a payout with a committed preparation omit it.
- `completion` is the `complete` command. Its exact payload is
  `JSON.stringify({generation,operation})`. It names the current trade
  revision, plus one when this request commits a new preparation. It can
  record only the already approved execution for this actor and transaction.

The coordinator saves the completion authorization in the same write that
marks finalization started. It checks the exact outputs after the provider
reply. If observation is delayed or the process restarts, the existing
observation worker can retry the signed transition for up to ten minutes.
It never resends a payment. A changed revision ends that authority.
The wallet can still reconcile the operation and obtain its receipts later.

The finalize payload returns `preparation` with its `recovery` signature
when requested and `completion` when accepted. Each receipt is independently
readable by signed command. The wallet verifies its preparation receipt and
observes the expected outputs itself before accepting completion. A missing
completion receipt leaves the exact signed command available for recovery.

The recovery envelope binds network, coordinator authority, account, participant,
trade/generation, operation/phase, exact request digest, authorized recipient and
encrypted bundle digest. Account and participant Ed25519 signatures authenticate
it. The existing command store commits ciphertext and input reservations before
effects. A coordinator BIP340 signature over SHA-256 of the canonical recovery
binding authenticates durable storage only. It is not an Ark completion receipt.
Routine trade relay copies and full exit collection are asynchronous.

`resume` and `reconcile` bind the active submit ID, digest and current fence.
Resume increments the fence while retaining that intent. `cancel` can retire
an unused standing preparation only before dispatch. It blocks late requests
for that operation and preserves the standing count.
Reconcile retrieves the accepted transaction through the
public SDK by ID, then reads every exact Ark output before clearing authority;
incomplete observations remain retryable. It uploads no wallet recovery record.

Claims expire after two minutes; a different owner or reacquisition after expiry
increments the fence. Dispatch binds the device, fence and operation digest.
The active operation is the writer’s only pending submission. Its input
reservations and encrypted recovery commit in the same transaction. Even
when a lease expires, that submission blocks ordinary handover. Finalization
requires the same operation ID. Observed completion clears it. A proven conflicting
seller spend can also retire that exact pairing as described below. These
records cannot revoke retained wallet keys or prevent direct Ark transactions. The
application enforces this for guarded saved operations and scoped marketplace
dispatch. New ordinary sends use the SDK lifecycle and shared input exclusions,
without a coordinator lease or mandatory relay/exit-collection prerequisite.
The coordinator can link
device claims for this wallet but holds no spending key.

`vectors.json`, `trade-lifecycle-vectors.json` and `trade-policy-vectors.json`
contain public test data only. Go and TypeScript verify the same
bytes, digest, signature, and six-leaf Taproot output. The contract vector uses
a fixture CSV delay of 86,016 seconds (168 × 512); time delays must be multiples
of 512 seconds. It tests Go/TypeScript interoperability; it is not a funding configuration.

Private standing admission and closure encrypt a `StandingWindowProof` with
NIP-44 to the service key. The signed payload's `standing` field and the
private status query's `standing_window` field both carry a
`StandingWindowEnvelope` (`{sender,box}`) directly. Only the encrypted
opening proof contains a credential. The temporary Ed25519 standing key
signs this UTF-8 JSON array:

```text
["arket.standing-window.v1",network,coordinator,key,purpose,trade_id,actor,credential]
```

`purpose` is `open`, `join` or `close`. `credential` is `[new,count,serial,signature]`
for `open` and `null` for `join` or `close`.

Coordinator-signed price quotes, match proofs and payment-readiness timing
proofs use BIP340 Schnorr signatures over SHA-256 of:

```text
["arket.rate.v1",network,coordinator,currency,rate,as_of,source]
arket.match.v4|coordinator|network|policy|tradeID|generation|window|matchedAt|method|paymentCap|reserve|routeCurrency|routeLabel
arket.timing.v3|coordinator|network|policy|tradeID|generation|window|paymentReadyAt|deadline|method
```

The signed price source is always `market`. The coordinator keeps individual feed names and URLs private.

Maker and taker commands bind the same ordered `paymentOptions` list. Each
entry carries `method`, `class`, the payment duration in `seconds` and an optional
`chatSeconds`. Only the match command specifies a selected `paymentMethod`. The first option's duration
is the trade row's `trade_window` and the `window` in the match proof.
The taker's selected option supplies `paymentCap` and the timing proof's `window`.
Both clocks start at the signed payment-ready timestamp. Both traders can
compose at match. While `matched`, only the buyer's messages enter the
shared transcript. In `funded` and `payment_sent` both traders can send
until the chat deadline. In `cancelling`, `cancellationState` preserves the
previous state's shared chat permissions.
Chat never authorizes sending fiat. Without
`chatSeconds`, chat closes at the payment deadline. Neither clock changes
the ability to report or confirm a payment. Regular SEPA requires at least
48 elapsed hours. Both commands bind the exact escrow reserve in seconds
and the SWIFT profile if offered.

Each chat message commits to its plaintext with SHA-256 of
`["arket.chat-opening.v1",network,coordinator,trade_id,generation,actor,text,salt]`.
While `matched`, the seller signs `holdForPayment` with the exact generation
alongside `cipher` and `commitment`. The command receipt acknowledges storage.
Only a verified `payout` transition to `funded` appends these messages to the
transcript, in order, before the original funding deadline. A hold racing that
transition can enter the open room until the earliest of the funding, payment
and chat deadlines. Other departures from `matched` discard the holds.
Preapproved payment instructions use `fundedOnly` and cannot be held.

The authenticated `chat` read with `id`, `actor` and optional `after` returns
[ChatPage](openapi.yaml). Advance `after` only from shared `messages`.
Sending `seen` instead of `after` acknowledges 1–100 distinct incoming
command IDs. The peer sees those IDs under `read`. Fetching a page or an
evidence transcript never acknowledges messages.

### Renewal consent and replacement proof

The first zero-fee `refresh` covers both current locks. It comes from the
taker’s `jointRenewal` for immediate joint readiness, otherwise from the
buyer’s `payout`. Opening a dispute requires a fresh authorization from the
trader opening it. Each `renew_escrow` binds the generation, both current locks
and any applicable dispute. The trader signs the exact registration, partial
forfeits and two bounded queue proofs. The arbitrator co-signs and the provider
executes the batch.

`refresh.queue` contains `expiresAt` in Unix seconds, `inspect` and `cancel`.
The latter two are standard base64 encodings of three concatenated 64-byte
Schnorr signatures in proof input order. The verifier restores the explicit
`SIGHASH_ALL` byte and rebuilds Ark's `get-intent` and `delete` messages with
that expiry. Both proofs cover the same two escrow inputs and exclude the
sponsor. They cannot create a payment. See [proof construction](../web/src/trade/renewal-queue.ts)
and [verification](../server/internal/market/renewal_queue.go).

The wallet reads the two expiries from the Ark indexer. The grant ends 48
hours after the earlier expiry or the signing time, whichever is later.
Without an indexed expiry it uses 45 days from signing. The coordinator's
displayed expiry cannot extend the grant.
Admission checks that the grant covers the escrow and a ten-minute margin.
Once less than ten minutes remain, a participant can sign again for the
same two coins. Lookup must still match the original registered proof and
message. The new signatures cannot supersede a batch that may have received
signing shares.

Ordinary renewal retains the scripts. During a provider migration the signed
`refresh.nextSigner` is the new x-only key. Both outputs must use the approved
successor with identical amounts, participant keys and exit rules. A trader's
`payoutKey` and the original operator must reconstruct the default Ark
receiving address before the wallet and coordinator can derive the new receiving script.
Disputes retain each signer change in `disputeRotations` across later renewals.

After observing the original inputs retired and the exact two replacements
in the recorded batch, the coordinator signs SHA-256 of the UTF-8 JSON array

```text
[domain,coordinator,network,policy,trade_id,generation,command_id,consent_digest,commitment_txid,refreshed_at,locks]
```

`arket.readiness-refresh.v1` binds the applicable payout or renewal consent.
`arket.dispute-refresh.v1` binds the dispute-opening command. The consent
digest hashes the command bytes followed by its raw signature. Each replacement
lock is an object in field order `role,txid,vout,value,script`, followed by
`signer` only after migration. The first output is the maker's and the second
is the taker's.
[Proof encoding](../server/internal/market/dispute.go) · [Wallet verification](../web/src/trade/model.ts).

One authorization can run with both traders offline. A subsequent renewal
requires a fresh participant signature on the replacement inputs. An unlocked
wallet can supply eligible free approvals automatically. A paid renewal binds a
separate sponsor input, exact fee and change. A verified fee change or unusable
input before registration can retire that approval with `409 renewal_fee_changed`.
A stale free approval presented after expiry or a signer change receives
`409 renewal_expired`. The wallet can retire that exact command even when
the refusal arrives through receipt lookup. A saved registration ID allows
the coordinator to resume that registration.
With a missing reply, [recovery](../server/internal/httpapi/renewal_recovery.go)
keeps all inputs reserved, fences the previous worker after its deadline and
checks the exact signed queue entry before cleanup. An empty queue alone
cannot release inputs. Once a signing share may have been sent, recovery
can only observe the recorded batch. Retiring a cleared, repriced approval
releases its own sponsor reservation atomically with the refusal.

The browser persists each exact signed trade command before dispatch. PostgreSQL
stores accepted and semantic rejection results under `(actor, command_id)`.
An exact retry reads the stored result. The coordinator can replace a previous
success with a definitive refusal for a stopped sponsorship or a provably
impossible seller pairing. Changed intent under the same ID fails. Signature
and domain validation precede receipt lookup.

Snapshots return a decimal cursor from the same PostgreSQL snapshot as their
entities. Authenticated Nostr changes reads resume with `after` set to the last
committed sequence. `listing_changed` includes the public listing summary captured at that revision. Public snapshots use the same summary. Opening the offer fetches its full terms. A `listing_removed` hint carries the trade ID and revision and removes that revision from the public book. The `trade_changed` event is visible only to participants.
Clients fetch the affected state. There is no event pruning in this slice; a
cursor ahead of the database emits `reset`, requiring new snapshots.

## Fixed-service Nostr envelopes

The app-hosted `/service.json` pins one service public key and one to three relay
URLs. The generated `ServiceRequestHeader` and `ServiceResponse` schemas describe
the envelope fields. Requests bind protocol/network/service, UUID, operation, exact payload
SHA-256, reply key and a two-minute expiry. Responses bind the same UUID, operation
and canonical request digest defined above. Actor/arbiter signatures above remain separate authorization.

Every request consists of a single UTF-8 JSON header (at most 1 KiB), one LF byte,
and the exact UTF-8 JSON input (at most 8 MiB). The header carries the optional
session and the lowercase SHA-256 of the uncompressed input. Its expiry must equal
the part expiry. The input may instead be a single gzip member (`1f 8b 08 00`,
no optional fields) when the original is at least 4 KiB, the member is smaller,
and the original is at most 32 times the member size. Only these inputs qualify.

- `execute` with a signed `dispatch`
- `take` with a signed `match` in the `prepare` or `return` phase
- `command` with action `funding`, `publish`, `activate_sale`, `pair_bond`, `payout` or `release`

Pinned NIP-44/NIP-59 libraries transport custom kind 58724 rumors. Base64 encode
the complete message once and split it into 16,000-character parts
`{g,i,n,t,e,r?}` carrying the group SHA-256 over the entire base64 text,
zero-based index/count, ASCII text, expiry, and response request UUID. Each part
has its own library-built seal/gift wrap. Reply chunk expiry equals the original
request expiry. Retained result bytes, group and count remain stable across retries.
The encrypted rumor has exactly one tag, `["t","arket.v1/request"]`,
`["t","arket.v1/reply"]` or `["t","arket.v1/hint"]`. Verify the rumor
ID and require its author to match the signed kind-13 seal. Kind 58724 is an
application convention inside kind 1059.

Service wraps carry the recipient `p`. On routes advertising NIP-40 they also carry `expiration` in seconds,
rounded up to the next five-minute boundary from the exact inner deadline.
At startup the coordinator reads NIP-11 and lists supporting URLs under `expirationRelays` in the bootstrap descriptor. Unknown routes omit the tag. Backups are durable NIP-78
kind 78 records with a domain `d` tag. Replicas store the same signed ciphertext.
The supplied relay requires NIP-42 owner authentication for backup retrieval.

Replies also carry one `X` tag per wrap. Its value is lowercase hex SHA-256 of
the UTF-8 string `arket.reply.v1:<request UUID>:<decimal part index>`. The
random UUID travels inside the encrypted request. Query position zero for the
count, then query missing positions with recipient and token filters in batches
of up to 32. Retried wraps for the same position share a token. Verify the seal
and inner response binding before admitting a reply. Messages are capped at 12 MiB encoded; Go business
payloads at 8 MiB. Aggregate partial assembly reserves 64 MiB before admission,
with at most 64 groups; these are buffer limits, not total process heap claims.

Existing encrypted records retain outgoing wraps and their original route before
first disclosure. A fresh channel/session re-envelopes the original signed inner
command. `receipt` reads the existing committed command without executing it;
missing receipts cannot cancel uncertain inputs. Relay acknowledgements establish
transport storage only. One working relay suffices; optional replica acknowledgements
are not a command prerequisite.

### Funded take and post-match pairing

For a new offer, the taker signs the exact contribution and its full return.
The prepare phase retains the required admission and recovery before dispatch.
Only `prepare` accepts a `grant`. Its `public_key` must match the signed
`match` actor. The coordinator checks the trade signature and any writer
claim before verifying the session proof and consuming its nonce. A valid
grant persists even if subsequent admission fails. Omit it
once authorized. A new session needs a fresh proof for the same signed take.

A fresh taker can include a signed `claim` for fence zero in this request.
The coordinator checks its account, actor, trade and generation, then grants
the lease only after admission. The response carries the storage signature
and either `writer` or `writerError`. A stale claim leaves admission intact.
Recovery checks the active writer before submitting any funds.
It refuses a new take if any normal settlement output would be below 330 sats.
The independently observed contribution can match while the maker is offline.
The match command freezes the amount and funding window under the offer lock.
The committed receipt carries the signed match stamp and take observation.

Preparation keeps the offer visible and open to competing takes. A buyer locks
the deposit. A seller locks the deposit and sale principal in one output. A
funded loser can request the exact signed return. The winning contribution
cannot use that route.

The signed offer fixes the publication deposit timeout at
`latestMatchAt + directFunding.fundingWindow`. The separate public deadline
can arrive earlier. After timeout, the arbitrator and provider can spend the
unpaired deposit together. For an expired unmatched offer the coordinator
checks the full return to the maker. A recoverable swept bond instead needs
`withdraw` with the generation, original lock and maker-signed batch proof.

A buyer-maker’s signed `directFunding.autoPairBuyer` authorizes the same-value
deposit move after unlock and verification of the winning take.

### Automatic maker pairing

The maker authorizes offline pairing when publishing. The app selects it
by default for eligible buy offers and new fixed-amount sales. The CLI,
MCP and API require an explicit opt-in for either role.

For a new automatic buy offer the wallet signs `funding` and `publish` with
`offlinePairing: {limitSats: "0", joint: true}`. The deposit commits to the
joint fill program. Omitting `joint` selects the original single-input
program. Both require the entire buyer deposit in escrow output 0, even
for a partial fill. The listing exposes `buyerPermit` so the seller can
reconstruct that output before signing.

**Immediate joint readiness.** Eligible drafts sign `directFunding.readyOnJoint: true`.
Buy offers also set `autoPairBuyer`. A sell offer must have a fixed amount
and omit both `autoPairBuyer` and `autoPairSellerMaxSats`. The taker accepts
the same terms in `match`.
This rule applies only when publication authorizes joint funding and the
winning take actually uses `take.joint`. An absent flag, a manual publication
or a separate take keeps the buyer approval step before readiness.

**Joint take.** Input 0 is always the maker’s deposit. The maker and taker
contributions go to outputs 0 and 1 under the same escrow script.

| Offer | Maker inputs | Escrow output 0 | Escrow output 1 | Change |
| --- | --- | --- | --- | --- |
| Buy | Deposit only, with emulator `price` and `maximum` both zero | Buyer deposit | Seller deposit and principal | Optional seller change at 2 |
| Fixed sell | Deposit and original sale output from the same publication | Seller deposit and principal | Buyer deposit | Seller change at 2, optional buyer change at 3 |

For a fixed sale, `salePermit` must match the original consent's `permit`.
Input 1 spends publication output 1. Neither `saleTxid` nor `shared` is
allowed on that consent. The seller receives the authorized sale input
minus principal as change. The taker signs all additional inputs and their
checkpoints. Return any taker change of at least 330 sats to the taker's
signed address. Append the emulator packet and anchor. The signed `match` includes
`operation` (this transaction ID), `locks` (output 1 only), and these
fields in `take.joint`.

- `checkpoints` lists only the taker's checkpoint txids in input order,
  1–99 for a buy offer or 1–98 for a sell offer.
- `change` is the taker's integer change in sats, zero if absent.
- `refund` is a taker-signed two-input payout through the taker and
  arbitrator branch. It returns both contributions at full value to their
  respective addresses, maker first. Use it only when funding settled
  without a valid match. A completed return retains the signed take and
  publication grant consent in `jointReturn` on the withdrawn offer.

Both wallets reconstruct the transaction ID from the signed take and
publication grant. If either side's inputs cannot use the joint path, omit
`take.joint` and fund a separate take before pairing. A joint-capable
deposit still permits separate pairing. After a 409 `joint_sale_unavailable`,
verify that the exact signed attempt has take status `refused` and retire
its saved operation before funding separately. A missing reply must resume
the original attempt.

For immediate joint readiness the taker embeds a signed `renew_escrow` as
`jointRenewal` at the top level of the match payload. It has its own command
ID and binds the taker, trade, listing revision, generation, both final
locks in output order and a zero-fee refresh with queue proofs. The taker
keeps the neutral refund and the single-output return with `returnIfCancelled`
and omits `timeoutReturn` and `pairedPenalty`. The renewal cannot release funds.

The coordinator checks the renewal before dispatch and verifies both final
outputs and their expiry coverage. Under the offer lock it commits pairing,
`readinessRenewal`, the match and timing proofs and follow-up in one `funded`
revision. `paymentReadyAt` equals `matchedAt`. No unilateral cancellation
or buyer approval penalty is available. Both traders may write immediately
until chat closes. Retracting or declining a cancellation preserves both
clocks even before a payout exists.

For a new automatic fixed sale the maker adds `offlinePairing: {limitSats, joint: true}` to the
signed `funding` reservation and repeat it on `publish`. The limit is
the smaller of the market maximum and 110% of the quoted sats, rounded
down. Publication output 0 is the deposit. The sale input must cover
the limit plus at least 330 sats for change. It stays spendable by its owner.

When the funds are ready, the signed `funding` reservation carries a private
`offlineGrant` containing `consent`, `pendingProof` and `publication`.
The latter is the unsigned deposit transaction. The sale input defaults to
its output 1. For a separate parent, include its unsigned transaction as
`salePublication`. A new transfer to the seller uses output 0.

`pendingProof` authorizes pending lookup for these exact inputs. `consent`
is a maker-signed `pair_bond` command at the original draft revision with
`generation`, `locks` (the publication deposit), `limitSats`, `permit`
and, for a separate parent, `saleTxid`. Sharing an existing sale input
adds `shared` with its `owner` (x-only public key), `value`, `vout` (0 or 1)
and second `permit`. Set `shared.joint` to true only for a source whose own
program supports joint funding. This selects the correct source script
independently of the current deposit. The two owners sign the same digest.
Each offer keeps its own deposit, price limit, destination and deadline.

Only a sale prepared with its own deposit can publish a `salePermit`.
It stays in the signed listing even if a later private grant uses another
sale output. That replacement permits separate pairing only.

Compute the scope as SHA256 of the UTF-8 pipe-separated sequence
`arket.offline-pairing.v2`, network and coordinator. Each permit is a
Schnorr signature over SHA256 of the concatenation of the following bytes
in order.

1. The 32-byte scope and each maker fill checkpoint txid in input order,
   in wire byte order. A buyer signs only the deposit checkpoint, including
   for a joint-capable offer.
2. For sellers only, the 32-byte change witness program.
3. The maker’s 32-byte escrow key, the cutoff (latest match time plus funding window)
   and the limit. Encode the last two as minimal Bitcoin Script numbers without
   push opcodes. The cutoff uses four bytes. The buyer’s zero limit uses none.

A seller can publish with just the deposit by omitting `offlineGrant`
and retaining `offlinePairing`. While the same deposit and generation
remain listed or paused and unexpired, the unlocked wallet can sign
`activate_sale` with `{generation, locks, offlineGrant}` at the current revision.
Register the grant before submitting a newly prepared transfer. Registration
does not change public terms or revision.

The first eligible match to reserve a shared input wins its use. A second
match can still be funded manually before its original deadline. For an
unmatched offer, a private `trade` read with `sale_bond` returns `pending`,
plus `spentBy` and the maker’s `spentConsent` only after another offer’s
confirmed automatic pairing consumed that input. Verify the signature,
deposit, limit, original outpoint and winning escrow independently. A fresh
`activate_sale` must include that `spentBy` and a different available input.
A personal spend or an uncertain submission never authorizes replacement.
Only a definitive `409 sale_input_reserved` permits selecting different
replacement funds at the same revision after checking status again.

The winning match consumes the permission once. Arket checks the taker
contribution, rate, amount, unspent inputs and deadlines. The Ark operator
checks the [spending program](../contracts/OfflinePairing.ark). Each maker fill input
requires the arbiter and the tweaked operator. Together these signers
could bypass the program. On automatic sales the transfer places the deposit
plus agreed price into escrow and pays change to the maker. Wallets reconstruct the operation in
`offlinePairing.operation` from that approval and the winning taker key.
An ineligible match leaves the maker to fund manually. No approval
covers fiat confirmation, release or dispute.

### Wallet-signed seller funding

An existing signed `directFunding.autoPairSellerMaxSats` still binds the original
publication reserve at output 1. It never permits selecting other wallet inputs.

The seller-maker's `pair_bond` spend combines the publication deposit and
wallet inputs. Output 0 holds the deposit plus principal. Any change goes
to the signed maker address. The encrypted command retains the signed payout.
The taker receives a compact maker signature over `generation`, the original
`locks`, the unsigned transaction ID in `operation` and the exact
`securePrincipal`. Either participant’s `complete` command can record the
verified output.

After the funding cutoff, the taker can request completion of an already
accepted pairing. The coordinator recovers that exact operation and checks
its output. If a required seller wallet input was spent elsewhere, the
coordinator verifies the conflicting spend, intact publication bond, absent
paired output and absence of a pending pairing. Only then can it retire
that operation and return `409 pairing_inputs` on its original receipt.
Silence or a missing output alone leaves the pairing pending.

If the maker remains unpaired with no accepted operation in flight at or
after `matchedAt + directFunding.fundingWindow`, the winning taker signs
`cancel_early` with `makerTimeout` and the exact signed return or a
zero-fee `refresh` for a recoverable contribution. The server
rechecks the cutoff under the offer lock. The writer admits the exact taker
return after that closure, including when it has the same transaction ID as the
losing-take return. The original maker bond is outside the return.

A funded take with exact unspent outputs whose remaining lifetime cannot cover
the funding and payment windows can use its signed return while the offer is
still open. The coordinator checks that those outputs still cover the return
and uses the same SQL lock to exclude a winning match. Missing provider
observations keep the exact attempt pending. For swept inputs, the return request
can carry a payer-signed zero-fee batch proof and one forfeit per input. The
coordinator reserves the batch under the same operation lock as the ordinary
return and the winning match. A retry with the original take command retrieves
the saved authorization. Completion binds the retirement of every original
input and the full wallet output to the same batch commitment.

The prepare phase retains a definitive admission refusal against the exact
taker command. After a local cleanup failure, repeating that admission gets the
same refusal even if availability changes. The worker records an authenticated
terminal phase only when the exact local submission is still prepared in the
current invocation. Refusal and dispatch metadata commit together. An attempted
submission or a restored submission with missing dispatch evidence continues
through exact recovery.

Marketplace `funding` reserves the maker’s initial Ark submission. Publication requires independent observation. Reading a receipt grants no new dispatch authority.

### Payment and release

Only the buyer can sign `replace_payout`. In `funded` this attaches the
first exact payout for immediate joint readiness or replaces one after a
verified renewal. The wallet checks both current outputs and waits for
acceptance before prompting payment. A buyer who already paid can still
report it. With an initial joint payout missing and no renewal yet, the
buyer can supply it in `payment_sent` without changing the report or clocks.
The seller must wait for the payout or an actual verified renewal before
release. The buyer's signed `paid` command must include
`renewedRelease`. This is the lowercase hex SHA-256 of the UTF-8 JSON array
defined in [Go](../server/internal/market/renewed_release.go) and
[TypeScript](../web/src/trade/model.ts). The array starts with
`"arket.renewed-release.v1"`, network, coordinator, policy, the compiler's
`codeHash` for [Release.ark](../contracts/Release.ark) including
the `sha256:` prefix, trade ID, generation,
payment readiness time and seller actor. Append one array per original lock
`[role,txid,vout,value,script]`, then one per payout `[value,script]`, in order.
Values are integer sats. A verified renewal preserves this commitment and the
payment clock. The seller still checks fiat receipt before approving release.

* With current buyer signatures the seller signs `{operation,payoutDigest}`.
  The operation is the unsigned Ark transaction ID. The digest hashes the
  UTF-8 JSON array of `"arket.release.v1"`, the operation, the two checkpoint
  IDs in order and the pending proof ID. Both sides verify the full transaction,
  input metadata and required signatures separately. The spending path
  requires the buyer, seller and provider.
* When a verified renewal replaces the inputs, the seller signs
  `{renewedRelease,payout}` with the same buyer commitment and an exact proposal
  for the replacement inputs. Arket applies the compiled checks locally before
  the arbitrator co-signs. For sale releases Arket uses the existing seller,
  arbitrator and provider branch only when no current buyer-signed payout remains. The wallet
  checks both approvals and the entire sequence of signed renewals before
  releasing spending signatures. Mixing the two payload formats is invalid.

A signed advance renewal for the same locks can arrive during review. Only the
seller's own next fee-free approval with unchanged settlement terms permits a
single retry after a definitive revision conflict. A lost reply requires receipt
recovery for the original command. Changed outpoints require fresh review.

### Early cancellation and independent returns

For a separate take the taker signs two permissions in `match`, both scoped to the
same exact `payout` back to their wallet.

- `returnIfOutbid: true` lets the pending observation job return a funded
  contribution after a different taker wins. The job checks the winner,
  verifies the original unspent output and reserves the return under the
  existing take lock. The wallet checks the resulting spend independently.
- `returnIfCancelled: true` lets the coordinator commit the taker's return
  alongside a maker's signed early cancellation. Pairing can change the
  maker's output. The taker outpoint, amount and destination must still
  match the signed take. A taker cancelling their own trade pays the usual
  penalty and cannot use this permission.

A new `match` can include `timeoutReturn: {id, signature}`. The signature covers
a separate `cancel_early` command for the same deployment, taker and trade,
using that ID and the listing revision plus one. The payload fields in order
are `makerTimeout` (true), `generation`, `previousState` ("matched"), `locks`
(original maker then taker, each in role, txid, vout, value, script order),
and the exact take `payout` (signedArkTx, checkpointTxs, pendingProof).
A legacy joint take signs this one timeout over both **paired** locks at revision
plus one. It includes `pairedPenalty` and `returnIfCancelled`, omits
`returnIfOutbid` and uses neither `pairedSignature` nor `conflictSignature`.
The timeout payout spends only output 1. The neutral refund spends both
outputs and is ineligible once matched.

Only a separate take on an offer with `offlinePairing` may include a second `conflictSignature` in
`timeoutReturn`. It covers the identical command at listing revision plus two.
Both timeout signatures must verify before the coordinator can start
automatic pairing. Otherwise the maker wallet handles pairing. The extra revision
is eligible after a proven spend of the sale output with both deposits intact,
or after independently observing the exact maker timeout spend.

For a separate take on a delegated buyer deposit the seller also signs `pairedSignature` at
listing revision plus two with the **paired** maker lock in place of the
publication lock. The match carries `pairedPenalty`, a separate seller-signed
submission spending only that paired deposit to the exact agreed penalty
outputs. Arket verifies the return and penalty before delegating. A missing
or invalid optional seller approval leaves the ordinary funded match intact.

At the cutoff, the coordinator rechecks the match under the trade lock.
Once payment opens, this timeout is ineligible. Until then, only early
cancellation can close the trade without payment. The paired penalty uses
the seller and arbitrator escrow branch. **Arket enforces this deadline.**
That branch has no Bitcoin timelock. The seller's pre-signature fixes the
destinations and amounts but cannot force Arket to wait.

After the funding deadline an automatic pairing may recover an existing
registration but cannot start a new one. If no registration is found, the
coordinator waits for the original publication timelock. It can then use
the same signed penalty and destinations as an ordinary missed deadline,
even after a provider outage. The old pairing and the penalty spend the
same maker bond. A failed lookup, an empty response or a finalization reply
alone cannot resolve this race. An observed pairing wins normally. An
observed penalty displaces the pairing and permits the signed taker return.
The signed match already retains the return transaction. The coordinator
reconstructs and verifies both commands, requires the exact eligible match at
the signed cutoff and rechecks it under the trade lock. A committed automatic
return belongs to the coordinator until independently observed. An older
take without this approval or a swept contribution requires the wallet.

`cancel_early` binds `generation`, `previousState: "matched"`, the original complete
`locks` array and the exact `payout` PSBT bundle or timeout batch described above. The locked SQL transition requires
a confirmed cancelling-party bond, no funding/pairing in flight and no payment-ready
clock or payout approval. For ordinary early cancellation, the cancelling trader's
confirmed inputs fund the penalty and principal return. For a full fill, the penalty is
`ceil(bond × slashBps / 10000)`. For a partial maker fill, first scale the bond by
`floor(posted × chosenFiat / maximumFiat)`, then apply the percentage. Clamp that
penalty to leave 330 sats of maker change and cover both recipients' minimum spendable
amounts. The coordinator receives `floor(penalty × slashPlatformBps / 10000)`.
The peer receives the remainder. Unused collateral returns to the original owner.

The coordinator checks each funding-closure flag against the authenticated match,
funding cutoff and exact contribution state before signing. SQL repeats the policy
check under the row lock. `makerTimeout` gives the winning taker a full return and
reserves the publication bond for the separately timed maker penalty. A seller-maker’s deposit and principal enter paired escrow together.

`return_cancelled` binds the same generation and original locks plus an exact bundle
spending only the innocent participant's contributions. For a swept independent return, the peer signs a zero-fee batch proof in
`refresh`. Its single output pays the sum of the peer’s original contributions
to their wallet. The command receipt reserves that leg. The coordinator
monitor or a progress request can resume the saved registration using its
co-signed proof and forfeits. A revised
provider expiry affects which forfeits the batch needs. The coordinator checks
the exact unspent inputs before resuming and records the observed leaf on that leg. A
missing registration receipt leaves the original attempt pending.
`complete` binds each original operation ID and requires independent Ark observation.
This is not cooperative cancellation and grants no signature over the peer's inputs.

The wallet calculates the review amounts from the same settlement allocation used
to build the payout. The receipt view totals each observed return's outputs for the
trader, including compensation paid by the other trader's return.
[Settlement allocation and receipt projection](../web/src/trade/model.ts).


## Dispute allocation and selected executor

Either trader can open a case after the original funding window ends, once
both paired outputs are verified and no conflicting operation is in progress.
The locked opening sets `statementDeadline` to 86,400 seconds after opening.
Each trader may submit one statement before that cutoff. A ruling binds
`reviewed: true` and the sorted, distinct `evidenceIDs` of both statements
or, once the deadline has passed, of all available statements. Only an empty
review includes `noStatementsAt`, equal to the exact deadline, alongside
`evidenceIDs: []`. Financial checkpoints retain the deadline and signed review.

The ruling payload binds `allocation` as exactly three rows keyed by
`principal`, `maker_bond` and `taker_bond`. Each has integer `buyerBps`, `sellerBps`
and `arbiterBps` totaling 10,000. Largest-remainder rounding is per row, with
buyer/seller/arbiter tie order, before recipient aggregation and final dust checks.
`feeSats` is the sum of the arbitrator column. `approvers` is `buyer`, `seller` or
`either`; `bundles` contains exactly those role-specific SDK payout bundles.

`accept_ruling` binds generation, ruling ID, digest and the actor's executor role.
Bitcoin preparation additionally signs `bitcoinSelection: true` and requires
the operator to open recovery for that exact ruling. Its accepted selection
has no Ark release bundle. Later fee approval reuses the selected receipt.
Its existing row-locked transition selects one bundle and commits the approval
receipt. The coordinator signs SHA-256 of these UTF-8 bytes with BIP340:

```text
arket.ruling-selection.v1|coordinator|network|policy|tradeID|generation|rulingDigest|executor|consentDigest
```

Here each digest is SHA-256 of canonical trade-command bytes followed by its raw
signature. The selected role, signed claim and selection proof are retained in
financial checkpoints. An unaccepted participant signature, lost reply or timeout
cannot select or replace a branch. Bitcoin selection also requires operator authorization bound to the current ruling.

If an accepted Ark payout needs renewed escrow and has no writer operation or
payout preparation, the selected trader can sign `renew_escrow` for the current
generation, dispute and both locks. The coordinator orders the renewal against
writer admission and permanently retires the original payout operation before
registration. Both replacement locks follow the [renewal rules](#renewal-consent-and-replacement-proof).
The prior ruling, consent and selection proof bind the original award and
executor. The selected trader reviews and signs a fresh `accept_ruling`
command for the replacement bundle.

### Reading a funded Take after interruption

The authenticated taker can send the original signed match command and its
recovery envelope through `take` with phase `status`. One SQL snapshot returns
the exact command's admission, Match receipt or authorized ordinary or batch
return. The coordinator can answer this read without contacting Ark. An unknown
command or a missing provider observation leaves a potentially dispatched
contribution pending. The wallet checks a Match receipt against its original
consent and verifies a return against the original inputs and full wallet output.
Admission stores the signed Match command in the coordinator database. The
coordinator retries funding observation after a restart and commits Match when
the original terms still apply. The wallet reads the receipt through status.
