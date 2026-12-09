# Arket v1 signed bytes

Ed25519 authenticates a **market persona**, not an Ark wallet or spending key.
Signatures are lowercase hexadecimal (64 bytes); public keys are lowercase
hexadecimal (32 bytes). UUIDs use lowercase canonical text. Money and revisions
are canonical unsigned decimal strings, at most 18 digits, with no leading zero
except `0`. Current trade commands use this separate domain:

```text
["arket.trade-command.v1",network,coordinator,action,command_id,actor,trade_id,expected_revision,payload]
```

Every entry is a string. `payload` is the exact serialized command body, including
its field order. Encode the outer array as compact JSON using Go `encoding/json` escaping
(lowercase `\u` escapes for `<`, `>`, `&`, U+2028 and U+2029). The command digest is SHA-256 of these UTF-8 bytes. Signatures
bind the current terms, revision and action; funding and settlement add their
independent amount, input, signature and observation checks. The nonfinancial
sample-reservation protocol has no executor or recovery importer.

Draft and match payloads bind `premiumBps`, an integer Bitcoin-price adjustment in
basis points. Zero or omission means market price. Its range is -9999 to 99900,
independent of the maker's side. Both participants consent to the same value.
The base `rate` remains the coordinator-signed observation; exact conversion uses
`rate × (10000 + premiumBps) / 10000`. The draft stores this value in trade details;
acceptance retains it with the fresh base quote and fixed sats. Recovery checkpoints
retain the premium and both original consents. Trading fees remain separate.

Every new draft and funded take binds `directFunding` to the exact `fundingWindow` in
seconds (3,600–28,800 in increments of 300) and optional `autoPairBuyer` for
buyer-maker offers. The coordinator refuses commands that set `bitcoinTakes`
or `advancePairing` to `true`. The wallet-funded take additionally binds `take`
(payer role, Ark rail, return address and account binding), the exact contribution
outpoints and the payer's return signatures. An offer without these signed funding
terms cannot accept a new match. Accepted command receipts and signed records are
retained. Compute the account binding as the lowercase SHA-256 digest of the
following UTF-8 JSON array.

```text
["arket.take-account.v1",account,trade_id,generation]
```

Before funding, the signed recovery envelope binds the same account and take
command digest. Match reads the exact taker outputs and maker bond. After the
locked revision, coverage and winner/return checks, the coordinator signs the
observation with its BIP340 key in the same transaction that commits the match.
The signed message is the SHA-256 digest of the following UTF-8 JSON array.

```text
["arket.take-observation.v1",command_digest,observed_at,usable_until]
```

The timestamps in the signed array are decimal strings in UTC seconds. The
observation must cover the funding window, the selected method’s maximum chat duration and the signed escrow reserve.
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
["arket.session-channel.v1","mutinynet","arket-local-v1",nonce,actor,reply_key]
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

Each trade persona grants that observer access through the `authorize` operation.
It signs this separate array with a new server-issued one-use nonce:

```text
["arket.session-actor.v1","mutinynet","arket-local-v1",nonce,session_observer,trade_actor]
```

The signature is bound to both keys. A trade command signature cannot grant session
access, and a grant copied to another observer fails. The account recovery key
and local wallet identifier are never used for session or command authentication.
The coordinator can associate permissions within that browser session; these
grants provide authorization, not network anonymity. Trade persona/chat children
are independently derived from the phrase and canonical trade UUID.

Device coordination uses the `writer` operation with a separate Ed25519 key derived
under `arket.keys.v1` / `mutinynet:coordination:0`. Both this coordination key and
the device's Ed25519 key sign the same bytes. The device key is derived from the
unlocked coordination key and a public per-installation salt; reload keeps that
device identity, while fresh storage creates a different device:

```text
["arket.writer.v2",network,coordinator,key,device,command_id,action,expected_fence,operation_id,phase,digest,trade_id,generation,actor]
```

All entries are strings. Keys, transaction IDs and digests use 32-byte lowercase
hexadecimal. Fences are canonical unsigned decimal strings. `status`, `claim`
and `release` require empty operation ID, phase and digest. `authorize` and
`dispatch` require an exact transaction ID and SHA-256 digest, and `submit` or
`finalize` phase. Financial payload digests bind UTF-8 `JSON.stringify` of the
saved request in this exact field order: `{signedArkTx,checkpointTxs}` or
`{arkTxid,finalCheckpointTxs}`. Array order and every PSBT byte are significant.
Both signatures and the domain are verified before SQL or saved-result lookup.
Trade commands also require the participant's signature over these same bytes.
The trade/generation scopes the SQL writer identity; account batch recovery has
empty scope fields. There is no v1 execution fallback. `archive` authenticates
account recovery reads without claiming a writer or granting spending authority.
Mutations save accepted and semantic rejection responses under `(key,command_id)`;
status always reads current state. A status response or replayed authorization
is not a fresh spending permit.
`dispatch` atomically authorizes the exact phase and records issued dispatch
authority against the supplied fence; no prior `authorize` is required. Its saved
receipt also cannot authorize a later effect without runtime enforcement.
The Nostr `execute` service operation carries `{authorization,payload,recovery}`: the signed dispatch
command plus the exact saved JSON payload string. The server verifies its digest,
phase and transaction ID. It then holds the writer handover lock through current
authority checks, SDK transport and exact result persistence, outside any SQL
transaction. A repeated receipt never bypasses that current-fence check. A durable
attempt without a result remains uncertain; preflight failures stay never started.

The recovery envelope binds network, coordinator authority, account, participant,
trade/generation, operation/phase, exact request digest, authorized recipient and
encrypted bundle digest. Account and participant Ed25519 signatures authenticate
it. The existing command store commits ciphertext and input reservations before
effects. A coordinator BIP340 signature over SHA-256 of the canonical recovery
binding authenticates durable storage only. It is not an Ark completion receipt.
Routine trade relay copies and full exit collection are asynchronous.

`resume`, `cancel` and `reconcile` bind the active submit ID/digest and current
fence. Resume increments the fence while retaining that intent; cancel requires
no issued dispatch. Reconcile retrieves the accepted transaction through the
public SDK by ID, then reads every exact Ark output before clearing authority;
incomplete observations remain retryable. It uploads no wallet recovery record.

Claims expire after two minutes; a different owner or reacquisition after expiry
increments the fence. Exact authorization/dispatch records bind the device and
fence as well as the operation digest. Authorized uncertain work blocks handover
beyond lease expiry; finalization requires a dispatched submit. Only observed
completion or unused-authorization cancellation clears it. These records coordinate application authority only:
they cannot revoke retained wallet keys or prevent direct Ark transactions. The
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
NIP-44 to the service key in `StandingWindowEnvelope` (`{sender,box}`). The
temporary Ed25519 standing key signs this UTF-8 JSON array:

```text
["arket.standing-window.v1",network,coordinator,key,purpose,trade_id,actor,credential]
```

`purpose` is `open`, `join` or `close`. `credential` is `[new,count,serial,signature]`
for `open` and `null` for `join` or `close`.

Coordinator-signed price quotes, match proofs and payment-readiness timing
proofs use BIP340 Schnorr signatures over SHA-256 of:

```text
["arket.rate.v1",network,coordinator,currency,rate,as_of,source]
arket.match.v4|coordinator|network|policy|tradeID|generation|window|matchedAt|method|chatCap|reserve|routeCurrency|routeLabel
arket.timing.v2|coordinator|network|policy|tradeID|generation|window|paymentReadyAt|deadline|method|sendBy
```

The maker signs the method, class and elapsed duration for each payment option. Timing uses the option selected at match and the signed payment-ready timestamp. Regular SEPA requires at least 48 hours. Elapsed windows encode zero for send-by. Maker and taker commands both bind the SWIFT profile if offered.

Each chat message commits to its plaintext with SHA-256 of
`["arket.chat-opening.v1",network,coordinator,trade_id,generation,actor,text,salt]`.
Opening a dispute binds a zero-fee refresh proof over
`["arket.dispute-refresh.v1",coordinator,network,policy,trade_id,generation,...]`.

The `renew_escrow` command binds the dispute, generation and three current
outpoints to a fresh participant-signed zero-fee refresh. A swept publication
bond uses the `withdraw` command with the generation, original lock and a
maker-signed batch proof for the full amount at the maker's approved address.

The browser persists each exact signed trade command before dispatch. PostgreSQL
stores accepted and semantic rejection results under `(actor, command_id)`.
An exact retry returns the original response bytes; changed intent under the same
ID fails. Signature/domain validation happens before looking up results.

Snapshots return a decimal cursor from the same PostgreSQL snapshot as their
entities. Authenticated Nostr changes reads resume with `after` set to the last
committed sequence. `listing_changed` includes the public listing summary captured at that revision. Public snapshots use the same summary. Opening the offer fetches its full terms. A `listing_removed` hint carries the trade ID and revision and removes that revision from the public book. The `trade_changed` event is visible only to participants.
Clients fetch the affected state. There is no event pruning in this slice; a
cursor ahead of the database emits `reset`, requiring new snapshots.

## Fixed-service Nostr envelopes

The app-hosted `/service.json` pins one service public key and one to three relay
URLs. Generated `ServiceRequest`/`ServiceResponse` schemas are the current wire
contract. Requests bind protocol/network/service, UUID, operation, exact payload
SHA-256, reply key and a two-minute expiry. Responses bind the same UUID, operation
and canonical request digest defined above. Actor/arbiter signatures above remain separate authorization.

Pinned NIP-44/NIP-59 libraries transport custom kind 58724 rumors. UTF-8 JSON is
base64 encoded, split into 16,000-character parts `{g,i,n,t,e,r?}`: group SHA-256,
zero-based index/count, ASCII text, expiry, and response request UUID. Each part
has its own library-built seal/gift wrap. Reply chunk expiry equals the original
request expiry; retained result bytes, group and count remain stable across retries.
The encrypted rumor has exactly one tag, `["t","arket.v1/request"]`,
`["t","arket.v1/reply"]`, `["t","arket.v1/hint"]`, or `["t","arket.v1/dispute"]`.
Dispute content carries a bounded package fragment `{g,i,n,t}`. Verify the rumor
ID and require its author to match the signed kind-13 seal. Kind 58724 is an
application convention inside kind 1059.

Service wraps carry the recipient `p`. On routes advertising NIP-40 they also carry `expiration` in seconds,
rounded up to the next five-minute boundary from the exact inner deadline.
At startup the coordinator reads NIP-11 and lists supporting URLs under `expirationRelays` in the bootstrap descriptor. Unknown routes omit the tag. Dispute wraps have a recipient
and can remain available for offline delivery. Backups are durable NIP-78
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
It refuses a new take if any normal settlement output would be below 330 sats.
The independently observed contribution can match while the maker is offline.
The match command freezes the amount and funding window under the offer lock.
The committed receipt carries the signed match stamp and take observation.

For a buyer-maker, the offer's signed `autoPairBuyer` term authorizes the wallet
after publication to pair the same-value bond when the device unlocks and
verifies the winning contribution. After matching, the maker's `pair_bond`
command binds the matched revision, original bond and same-value paired escrow
output. A combined seller review adds `securePrincipal` equal to the matched sale
amount. The maker's wallet executes the co-signed pairing. Either participant's
`complete` command can record the exact output observed by Ark. The seller
needs that recorded pairing before preparing the separate principal transaction. If the
funding cutoff passes without an accepted pairing, the winning taker signs
`cancel_early` with `makerTimeout` and the original signed return. The server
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

Marketplace `funding` and `lock` refer to exact Ark wallet submissions and
independently observed Ark outputs. `release` authorizes the Ark payout already
bound to the trade. Obsolete external funding or payout fields are refused;
an existing receipt is read-only evidence, not new dispatch authority.

### Early cancellation and independent returns

`cancel_early` binds `generation`, `previousState: "matched"`, the original complete
`locks` array and the exact `payout` PSBT bundle. The locked SQL transition requires
a confirmed cancelling-party bond, no funding/pairing in flight and no payment-ready
clock or payout approval. For ordinary early cancellation, the cancelling trader's
confirmed inputs fund the penalty and principal return. The coordinator receives
floor(bond / 2), and the peer receives the remainder.

The coordinator checks each funding-closure flag against the authenticated match,
funding cutoff and exact contribution state before signing. SQL repeats the policy
check under the row lock. `makerTimeout` gives the winning taker a full return and
leaves the maker's full bond for a separate return. `sellerDefault` has one return
executed by the buyer. It returns the buyer's bond and splits the seller-maker's
paired bond under the funding-closure policy.

`return_cancelled` binds the same generation and original locks plus an exact bundle
spending only the innocent participant's contributions. For a swept independent return, the peer signs a zero-fee batch proof in
`refresh`. Its single output pays the sum of the peer’s original contributions
to their wallet. The command receipt reserves that leg. A progress request
resumes a saved registration using its co-signed proof and forfeits. A revised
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

The current ruling payload binds `allocation` as exactly three rows keyed by
`principal`, `maker_bond` and `taker_bond`. Each has integer `buyerBps`, `sellerBps`
and `arbiterBps` totaling 10,000. Largest-remainder rounding is per row, with
buyer/seller/arbiter tie order, before recipient aggregation and final dust checks.
`feeSats` is the sum of the arbitrator column. `approvers` is `buyer`, `seller` or
`either`; `bundles` contains exactly those role-specific SDK payout bundles.

`accept_ruling` binds generation, ruling ID, digest and the actor's executor role.
The isolated Bitcoin preparation choice additionally signs `bitcoinSelection: true`;
the normal service rejects it while that capability is disabled. Its accepted selection
has no Ark release bundle. Later fee approval reuses that selected receipt, never another
consent or an alternate executor.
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
generation, dispute and three locks. The coordinator orders the renewal against
writer admission and permanently retires the original payout operation before
registration. Observed replacement locks retain the same scripts and values.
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
