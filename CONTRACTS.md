# Escrow contracts and the trade lifecycle

[The system map](docs/system-map.md) shows where the wallets and services run.
[The Nostr guide](docs/nostr-and-authority.md) covers the messages they exchange.

[ARCHITECTURE.md](ARCHITECTURE.md) defines trade policy.

## 1. The people and their keys

| Name used here | Responsibility |
| --- | --- |
| Buyer, B | Sends fiat outside Arket and receives Bitcoin. |
| Seller, S | Supplies Bitcoin and confirms receiving fiat. |
| Arbitrator, A | Reviews disputes and co-signs the authorized outcome. The combined Arket coordinator/arbitrator service holds this authority. |
| Ark provider, P | Runs the Ark protocol, co-signs online Ark transactions and supplies protocol observations. This is a different service from Arket. |

The maker creates the offer. The taker accepts it. Either can be the buyer or the seller.

The wallet derives separate keys for ordinary Bitcoin spending, each trade's
escrow, marketplace commands, chat and recovery. An avatar is a recognition aid,
not a key or proof of identity. Escrow keys also depend on the funding generation,
so new funding cannot silently reuse an old contract identity.

| Signature | What it authorizes or authenticates |
| --- | --- |
| Persona Ed25519 signature | An exact market command, such as accepting terms, reporting payment or approving release. |
| Escrow Bitcoin Schnorr signature | Spending particular inputs through a particular script into the exact transaction outputs. |
| Arbitrator signature on a ruling | The named case, generation, evidence, contribution matrix and allowed executing traders. |
| Nostr seal signature | Who sent the encrypted application message. It does not authorize the enclosed financial action by itself. |
| Scoped writer signatures | Which device may submit this trade's exact saved operation and phase. They are not an ordinary-wallet spending requirement. |

A signed "I've paid" command is the buyer's statement. It is not a bank receipt
and cannot move escrow funds alone.

Source: [keys.ts](web/src/wallet/keys.ts), [signed-byte formats](api/signing.md),
[trade.ts](web/src/wallet/trade.ts).

## 2. What the escrow contract actually is

The contract is a Bitcoin Taproot output with several spending branches. A
branch specifies whose signatures are required, sometimes with a relative
timelock. The SDK builds these scripts and transactions.

An Ark VTXO is a virtual transaction output supported by an underlying
transaction graph. Spending it inside Ark does not require a new Bitcoin
confirmation for every payment. Enforcing an exit on Bitcoin is a different
operation that needs the relevant signed graph, usable inputs and network fees.

The fully paired escrow has these six branches:

| Branch | Required signatures | Additional condition |
| --- | --- | --- |
| Normal online settlement | B + S + P | Ark provider participates. |
| Online buyer/arbitrator settlement | B + A + P | Ark provider participates. |
| Online seller/arbitrator settlement | S + A + P | Ark provider participates. |
| Direct Bitcoin buyer/seller branch | B + S | The output's CSV delay has matured on Bitcoin. |
| Direct Bitcoin buyer/arbitrator branch | B + A | The output's CSV delay has matured on Bitcoin. |
| Direct Bitcoin seller/arbitrator branch | S + A | The output's CSV delay has matured on Bitcoin. |

In Arket, “2-of-3” counts the buyer, seller and arbitrator. Each branch specifies a pair from those
three. Every online branch also requires the provider’s signature.

The arbitrator alone cannot spend. Neither can the Ark provider alone through
one of these escrow branches. The provider's separate checkpoint reclaim branch
is described below.

The script does not know whether a bank transfer arrived, whether evidence is
credible, or which allocation is fair. Those checks belong to the participants
and application. A valid pair can authorize a spend under the script, so
collusion by a trader and the arbitrator is a real trust boundary.

Trade IDs, generations, amounts and destinations are bound by derived keys,
signed terms and transaction validation. Do not assume that a field in the
application's contract description is itself a Bitcoin opcode.

Source: [escrowScript and makerBondScript](web/src/wallet/contracts.ts),
[tradeInputs and payout validation](web/src/trade/model.ts),
[Go validation](server/internal/market/funded.go).

## 3. Why the maker's first deposit has a different contract

At publication, the taker does not exist yet. The maker's deposit therefore
has three spending paths.

| Path | Required signatures |
| --- | --- |
| Normal online spend | Maker + A + P |
| Online spend after the signed latest match time plus funding window | A + P |
| Direct Bitcoin spend after its CSV delay | Maker + A |

Once the taker has locked their deposit, the maker's wallet and arbitrator
authorize a same-value transaction into the full paired escrow. The provider
co-signs that transaction. This action is called `pair_bond`.

Pairing spends the original deposit and creates a new output for the same amount. The coordinator
cannot change the original script by editing the trade in its database.

Pairing matters for disputes. After it completes, either designated trader can
settle with the arbitrator and provider, including when the other trader is
absent. Before pairing, the delayed branch lets the arbitrator and provider settle an admitted maker no-show claim while the maker is offline. The script enforces the time and signers. The coordinator checks the accepted match and missed funding deadline, returns the taker’s contribution separately, and splits the matched maker deposit between taker and platform. At the maximum fiat amount the full posted maker deposit is at risk. For a partial fill, the penalty follows the accepted fiat fraction of that deposit, rounded down, with a 660-sat minimum penalty and at least 330 sats returned to the maker. Voluntary early cancellation by the maker uses the same amount. An unmatched listing never qualifies for a claim.
Arket does not admit the trade to fiat payment until pairing and the other
required funding are observed.

## 4. Where the money goes

A fully funded trade has three contributions, even when two are created by
one transaction:

| Contribution | Who supplies it | Amount |
| --- | --- | --- |
| Maker deposit | Maker | 5% of the offer's maximum, fixed in sats at publication. |
| Taker deposit | Taker | 5% of the accepted Bitcoin amount. |
| Sale principal | Seller | The accepted Bitcoin amount. |

Currency-priced offers show an approximate sat amount until acceptance. The
taker accepts a fresh signed rate, the maker's premium and an exact amount.
A positive premium raises the Bitcoin price above market; a negative premium
lowers it. Both roles use the same rule. The premium is part of the price,
separate from trading fees, and both participants sign it. That fixes the trade's
sats. Later price changes do not reprice it or change the original maker deposit.

Normal completion returns each deposit minus that participant's trading fee:
0.5% of the accepted principal for the maker and 1% for the taker. The wallet and
coordinator check that each final settlement output reaches 330 sats before
admitting a new take. Marketplace fees are separate from any applicable
network fee.

For example, take a fixed 100,000-sat offer with two 5,000-sat deposits.
The escrow pool is 110,000 sats:

| Role arrangement | Buyer receives | Seller receives | Trading fees |
| --- | --- | --- | --- |
| Maker buys, taker sells | 104,500 sats, principal plus remaining maker deposit | 4,000 sats, remaining taker deposit | 1,500 sats |
| Maker sells, taker buys | 104,000 sats, principal plus remaining taker deposit | 4,500 sats, remaining maker deposit | 1,500 sats |

This example assumes the offer maximum and accepted amount are both 100,000
sats. A range offer can have a larger maker deposit.

Source: [terms.ts](web/src/trade/terms.ts),
[payout projection](web/src/trade/model.ts),
[PayoutOutputs](server/internal/market/funded.go).

## 5. A normal trade, step by step

```text
draft -> listed -> matched -> funded -> payment_sent -> releasing -> completed
         deposit   terms      ready      fiat report     payout      observed
         observed  accepted   for fiat                  in progress
```

An unmatched maker can pause `listed -> paused` and explicitly resume `paused -> listed`.
Pausing hides the offer without moving funds; resuming freshly checks the same publication
deposit. Either state can withdraw directly. If Ark reports the publication bond expired or
swept and recoverable, the maker approves a zero-fee batch returning that exact
bond to their original wallet. The maker and arbiter sign. The coordinator
retains registration and batch receipts and checks both the retired input and
the exact return output before marking the offer withdrawn. Pause, match and
withdrawal serialize under the same trade-row lock. A losing funded take can recover its exact contribution to the
original payer. When Ark reports a swept contribution, the payer can approve a
zero-fee batch returning the full amount to the original address. The offline
peer of an early cancellation can use the same batch mechanism for their own
return. Each authorization reserves its original inputs. Retries resume the
saved registration or check the saved commitment and wallet output.
[Return authorizations](api/signing.md#early-cancellation-and-independent-returns).

A trade detail request can advance an approved swept-bond withdrawal and return
the updated recovery summary in the same reply.

### Step 1. Create and publish the offer

The maker chooses the side, up to eight named payment methods, currency amount or range, premium and chat
timer. After reviewing the terms, they confirm their trade persona to create an
unfunded draft. A separate approval locks the publication deposit. Their persona
signs the exact market terms.

Mandatory marketplace standing admission happens before funding. A new
participant uses the explicit New state under the same rules as everyone else.

The SDK constructs funding from the maker's ordinary wallet into the publication
deposit. The wallet saves the exact operation before dispatch. The Go service
checks scoped execution authority and retains the encrypted recovery record.
It forwards the authorized SDK submit/finalize requests to the Ark provider.

The browser and coordinator check the exact Ark funding output. The coordinator
then records the offer as `listed`. A button click or relay acknowledgement
does not establish that the deposit exists.

`Trades` keeps the maker's drafts, open and paused offers in **Your offers**, separately
from **In progress**. Paused offers survive reload and account restore, retain their exact
deposit and persona, and remain absent from the public market until explicitly resumed.

### Step 2. Accept the offer

The taker reviews the exact amount, rate, fees, window and trade persona.
For new offers the maker can be offline when the contribution is funded and
matched. Retired advance-pairing offers are read-only.
When the taker confirms funding, their persona signs the acceptance and the required standing
declaration. Confirmation may reuse
an SDK payout address prepared during review; preparation admits no participant or funds.
The worker prepares the exact contribution and a payer-signed full return. The coordinator
admits the standing declaration and retains the encrypted checkpoint before the scoped
writer can submit the SDK transaction. The offer remains available during preparation.

Match independently verifies the taker's exact scripts, values and outpoints and
checks the maker's bond in one bounded provider read. Under the offer row lock, the coordinator rechecks remaining
coverage, commits one winner, and retains its signed observation with the accepted
consent and receipt. There is no separate Observe request. Not-yet-eligible funding
keeps the same take pending; only affirmative loss can authorize its exact return.
Retrying the same command recovers its original receipt. When the wallet already needs full trade details,
it can request the original funded-match receipt in that authenticated read. The coordinator returns it only
to the authorized taker, and the wallet verifies it against the exact saved command before recording it.
When recovery needs a direct command receipt lookup, the wallet checks before reconciling
funding and again before dispatch. The invocation that just created the command and observed
its funding sends directly after retaining the transport. An authenticated funding refusal
permits a new transport over the same signed command. [Saved match dispatch](web/src/wallet/trade-runtime.ts).
For a losing funded take, the payer and arbitrator can
authorize the full return through the actual escrow leaf with the Ark provider. The payer
can recover the original consent and phases on a fresh profile with both peers offline.

The state becomes `matched`. This fixes the trade terms, but **does not start
the payment clock** and does not yet authorize fiat instructions.

### Step 3. Lock the remaining contributions and pair the maker deposit

The seller-taker's winning contribution already includes the deposit and principal as
separate outputs in one SDK transaction. The seller-maker explicitly funds the principal
after matching.

All contributions are funded with spendable Ark from Wallet. A seller-maker who
needs more funds can receive Bitcoin in Wallet and wait for its Ark conversion
before returning to approve the principal. That conversion is not a trade
contribution; only the independently observed escrow output secures it.

The buyer-maker can authorize the same-value move at publication. Their device
signs after unlock and verification of the winning take. The seller-maker chooses
**Lock sale Bitcoin** and reviews the deposit move and exact principal together. The
wallet observes the move before funding principal. The arbitrator co-signs the
deposit move, and the maker's wallet continues through the Ark provider.
Pairing requires the maker, arbitrator and Ark provider.
Either trader can record the completed move through **Check progress** once Ark
shows the exact paired output. Its current spendability is checked separately
when a later action needs to spend it.

If the funding window ends before the maker authorizes pairing, the taker can
recover their full contribution using the taker and arbitrator signers with the
Ark provider. The return spends only the taker inputs. The coordinator records the separate maker penalty at claim admission and settles it when the publication bond matures.

Arket verifies the actual output references, scripts, values and eligibility.
The coordinator's "funded" label cannot substitute for those observations.

### Step 4. The buyer pre-signs the exact normal payout

After all three contributions and pairing are verified, the buyer's wallet
builds and signs the exact normal payout through SDK APIs. This includes its
checkpoint transactions and the proof used for pending-transaction recovery.

The browser durably saves this authorization before disclosing it. The
`payout` command carries it to the coordinator, which checks the expected
inputs, outputs and buyer signatures.

The buyer has authorized a particular payment to their wallet and the agreed
deposit/fee outputs. They have not given a blank cheque to the seller.
The seller's signature and provider participation are still missing.

This accepted transition sets `funded`, records `paymentReadyAt`, and signs
the timing proof. The payment-and-confirmation clock starts here.

### Step 5. Exchange instructions and report payment

Once the trade is funded, the traders use encrypted chat to exchange payment details. The buyer pays the seller outside Arket using the method in the offer.

The buyer's "I've paid" action signs a `paid` command. The coordinator records
`payment_sent`. No escrow signatures are supplied by the bank, and Arket
cannot infer fiat receipt from that state.

### Step 6. The seller confirms receipt and releases

The seller checks receipt outside Arket, then approves the exact payout.
Their persona signs `release`. The wallet verifies that consent before adding
the seller's Bitcoin signatures to the saved transaction.

For a fully paired normal trade, the selected spend branch is **B + S + P**.
The arbitrator is not an additional required escrow signer on this branch.
The coordinator still validates the operation and controls its own market
transition.

The executing wallet saves the exact submission and final phase, then commits
the verified provider response and final checkpoints through `prepared`.
Its SQL receipt must match the saved finalize phase before dispatch; a lost
reply is reconciled through the same command. The buyer can be offline.

On reopening or fresh phrase restore, the buyer recovers their original encrypted
authorization and this immutable preparation through the existing coordinator
archive and journal, including for completed trades. Recovery verifies and saves
the final phase, then independently observes its outputs. It creates no new
signatures or submissions. Until the recipient retains a copy, recovery depends
on coordinator retention and availability; the phrase alone cannot recreate
missing transaction material. See [trade recovery](web/src/wallet/trade.ts) and
[session orchestration](web/src/wallet/trade-runtime.ts).

Recovery discovery also checks older owned memberships outside the ten recent trades.
Authenticated summaries supply only generation/operation locators; the worker checks
its exact saved phases before requesting a full trade. It needs no pending outgoing
payment and no Activity visit. These locators grant no signing or spending authority.

### Step 7. Finalize, observe and record completion

The journal saves each exact financial phase before dispatch. Through the
trade-scoped writer, the Go service forwards the saved request to the provider
and persists its result.

Arket then checks the actual Ark payout outputs before recording completion.
A successful command receipt means the coordinator accepted a command. It does
not by itself prove that the buyer's Bitcoin arrived.

A lost reply resumes the original operation. It must not create a different
payout, sign a replacement automatically or release uncertain inputs.

A completed trade shows its observed Ark allocation and can open Wallet. It
cannot initiate a second payout. An ordinary Wallet Bitcoin withdrawal or
supported Lightning payment has its own destination, input selection, fee review,
consent and receipt. It does not change the completed trade.

An uncertain external experiment is evidence only: the signed records and
original inputs remain reserved, but there is no marketplace continuation or
replacement executor.

Source for this sequence:
[trade-runtime.ts](web/src/wallet/trade-runtime.ts),
[financial.ts](web/src/wallet/financial.ts),
[writer.ts](web/src/wallet/writer.ts),
[writer execution](server/internal/httpapi/writer_execution.go),
[trade transitions](server/internal/httpapi/trade.go).

### Every state a trade can have

The line at the top of this section is the happy path. A trade row admits the
states below. These are trade-state transitions, not transport states. A signed command
proposes the next state and the store checks and commits it under the trade-row
lock. Provider observation remains separate from the locked commit.

| State | Entered by | Left by | What it means |
| --- | --- | --- | --- |
| `draft` | The maker's `draft` command | `publish` → `listed` or `paused`, after the maker bond is observed and standing admitted | Signed offer terms. Funding can be reserved here; `discard` only marks an unfunded draft inactive. |
| `listed` | `publish` (maker) | `pause` → `paused`; the winning `match` (taker) → `matched`; `withdraw` (maker) → `withdrawing` | Publicly matchable until the public timer ends. |
| `paused` | `pause` (maker), or a funded `publish` with insufficient lifetime | `resume` → `listed`, after the same bond is observed again; `withdraw` → `withdrawing` | Hidden from the market; the bond stays locked. |
| `matched` | `match` (taker); exactly one take is committed | `payout` (buyer) → `funded`; `cancel` (either trader) → `cancelling`; `cancel_early` → `refunding`; `dispute` → `disputed` once fully secured | Terms are fixed. `pair_bond`, `funding` and `lock` secure contributions here without changing the state. No payment clock runs. The seller can open the conversation while the secured trade awaits the buyer's payout authorization; the locked store still admits new messages only in its writable states. |
| `funded` | `payout` (buyer): all three locks and pairing observed, payout authorization accepted | `paid` (buyer) → `payment_sent`; `cancel` → `cancelling`; `dispute` → `disputed` | Payment-ready. The payment window runs and both traders can chat. |
| `payment_sent` | `paid` (buyer) | `release` (seller) → `releasing`; `cancel` → `cancelling`; `dispute` → `disputed` | The buyer reports fiat sent; this is not bank proof. |
| `releasing` | `release` (seller) | `complete` → `completed`, after the payout's exact Ark observation | The seller approved; the payout is being finalized. |
| `completed` | `complete` | Nothing; terminal | The normal payout is observed. |
| `withdrawing` | `withdraw` (maker of a listed or paused offer) | `complete` → `withdrawn` | The bond return is being finalized. |
| `withdrawn` | `complete` | Nothing; terminal | The full maker bond is back, with no fee. |
| `cancelling` | `cancel` (either trader), from `matched`, `funded` or `payment_sent` | `decline` (peer) or `retract` (author) → the previous state; `refund` (the other trader) → `refunding`; `dispute` → `disputed`; eligible `funding` → `matched` | A cooperative cancellation is proposed, not yet accepted. A funding reservation can displace an unaccepted pre-readiness proposal. |
| `refunding` | `refund` (the other trader's consent), or `cancel_early` (one trader alone) | `complete` → `refunded` after observation of the authorized returns | Early-cancellation legs are independent. Seller-default closure has one authorized return. |
| `refunded` | `complete` | Nothing; terminal | All authorized returns are observed. |
| `disputed` | `dispute` (either trader), from `matched` once fully secured, `funded`, `payment_sent` or `cancelling` | `accept_ruling` (a permitted trader) → `adjudicating`; `evidence` and `ruling` advance the case here without changing the state | The case is open and chat is frozen. |
| `adjudicating` | `accept_ruling`, or `bitcoin` in the isolated acceptance runtime only | `complete` → `resolved` | The executor is selected; the award is being executed. |
| `resolved` | `complete` | Nothing; terminal | The ruling's Ark payout is observed, or its Bitcoin payout is confirmed. |

`cancel_early` also carries the funding-closure decisions in
[ARCHITECTURE](ARCHITECTURE.md#funding-deadline-and-returns): the maker never
secured the post-match bond, or the seller never attempted principal.
`prepared` commits the payout preparation inside `releasing`, `refunding` and
`adjudicating` without changing the state, and `chat` never changes it.

Source: [market transitions](server/internal/market/transition.go),
[command orchestration](server/internal/httpapi/trade.go),
[state CHECK](server/internal/store/schema.sql),
[availability rules](server/internal/market/command.go),
[early-cancellation rules](server/internal/market/early_cancel.go).

## 6. Other ways a trade ends

| Outcome | Who approves and signs | What must be observed |
| --- | --- | --- |
| Withdraw an unmatched offer | Maker authorizes the exact return. Maker + A + P spend the publication deposit. SQL prevents withdrawal from racing an accepted match. | The full maker deposit returns without a trading fee or penalty. |
| Unilateral cancellation before payment readiness | Cancelling participant and arbiter sign only that participant's inputs. The peer later signs their own return with the arbiter. | The cancelling trader loses their confirmed deposit, half to the peer and half to the coordinator. The odd satoshi goes to the peer. Sale principal returns intact. Neither return needs the other trader's signature. |
| Cooperative cancellation | Both participants sign the exact returns. The transaction must satisfy the actual scripts of the observed deposits, including any still-unpaired maker deposit. | The observed funds return to their original owners. Pending funding is reconciled first. |
| Ordinary Ark dispute | The arbitrator signs the exact ruling. The first permitted trader whose approval commits explicitly accepts and signs. That selected trader + A + P spend the fully paired escrows. | The exact award outputs exist in Ark. The absent trader's signature and recovery acknowledgement are not required. |
| Direct Bitcoin dispute | Separate reviewed authorization, signatures, fees, graph verification and Bitcoin execution are required. | Bitcoin confirmation of the exact payout. |

### Spend-path audit

`B` = buyer, `S` = seller, `A` = Arket arbiter, `P` = Ark provider. These are
transaction signers, not the full list of market approvals. For example, accepting
an offer identifies the winning taker; that receipt is not a signature spending the
maker's bond. The table describes economic outputs. For Ark payout transactions,
[`ValidatePayout`](server/internal/market/funded.go) also requires the exact SDK
anchor, checkpoint bindings and selected input leaves. Amounts are integer sats;
a matching total does not make different destination scripts interchangeable.

| Spend | Exact input → authorized outputs | Signers and where to check |
| --- | --- | --- |
| Pair maker bond | Original publication-bond outpoint → the full observed value at the paired script derived from the matched buyer and seller, arbiter, operator and exit delay. No principal moves in this transaction. | Maker + A + P. [Wallet template](web/src/trade/model.ts) (`bondPairingTrade`, `payoutTemplate`); [coordinator](server/internal/httpapi/trade.go) (`pair_bond`); [signed substitution tests](server/internal/market/funded_test.go) (`TestPairBondRejectsValidMakerSignatureForDifferentDestination`). |
| Normal release | All three paired locks → buyer's script: principal + buyer bond − buyer fee; seller's script: seller bond − seller fee; coordinator's fee script: both fees. | B + S + P. Buyer signs first; seller signs the saved transaction after confirming fiat receipt. [Output and signature checks](server/internal/market/funded.go); [same-total wrong-recipient test](server/internal/market/funded_test.go); [wallet signing and recovery](web/src/wallet/trade.ts). |
| Dispute payout | All three paired locks → buyer, seller and arbiter scripts with the exact sats derived from the signed allocation matrix; omit zero awards. | Selected trader + A + P. The other trader cannot replace the selected executor, even if both were eligible. [Ruling verification](server/internal/market/dispute.go); [competing approvals](server/internal/httpapi/trade_test.go); [wallet branch tests](web/src/wallet/dispute.test.ts). |
| Unmatched withdrawal | Original publication bond only → full value to the maker's script. | Maker + A + P. [Output check and full-return test](server/internal/market/funded_test.go) (`TestUnmatchedWithdrawalReturnsOnlyFullMakerBond`). |
| Losing take return | Only the rejected payer's exact funded contribution(s) → their full sum to the payer's script. | Payer + A + P. [Wallet template](web/src/trade/model.ts) (`takeReturnTemplate`); [return admission and signing](server/internal/market/take.go). |
| Early cancellation | One participant's inputs per return. The cancelling leg returns any principal intact and splits that participant's confirmed deposit between peer and coordinator (odd sat to peer). The independent peer leg returns its contributions intact. | That leg's participant + A + P; never the offline peer's inputs. [Per-leg plan and checks](server/internal/market/early_cancel.go); [independent-return tests](server/internal/httpapi/early_cancel_test.go). |
| Cooperative cancellation | Observed original locks only → one return per funded owner, summing that owner's observed contributions. | Both traders approve exact returns; paired inputs use B + S + P, and any unpaired maker bond also needs A on its input. [Output and leaf checks](server/internal/market/funded.go); [matched-subset tests](server/internal/httpapi/trade_test.go) (`TestMatchedCancellationReturnsOnlyObservedContributions`). |
| Dispute renewal | Three existing paired locks → the same three escrow scripts and values at new outpoints, not a payout. | The requesting trader + A sign the scoped registration and forfeits; P executes the batch. [Wallet construction](web/src/wallet/trade.ts) (`signDisputeRefresh`); [registration and forfeit checks](server/internal/market/dispute.go) (`ValidateDisputeRefresh`); [replacement checks](server/internal/httpapi/trade_test.go) (`TestDisputeRefreshAdmissionAndArbiterReviewRefresh`). |
| Paid dispute renewal | Three paired locks and one wallet VTXO → the same three escrow contributions plus change to the payer's input script. | The payer approves the exact fee and signs their wallet input. A co-signs the three escrow inputs. The coordinator retains the fee input and verifies all replacements against the recorded batch. [Fee review](web/src/wallet/trade-runtime.ts) · [Paid authorization checks](server/internal/market/dispute.go) · [Batch receipt](server/internal/store/trade.go) |

If an accepted Ark ruling needs renewal before the writer has recorded a
payout operation, the selected trader can authorize a renewal of the three
locks. The coordinator fences the old payout before starting the batch. The
renewed payout keeps the award and executor and requires fresh consent to its
new inputs. Payouts with unresolved dispatch remain on their exact recovery
path. See [renewal admission](server/internal/httpapi/trade.go) and the
[dispatch fence](server/internal/store/trade.go).

**Without P:** none of the fast Ark spends above can finish on their fast leaf.
The [actual Taproot leaves](web/src/wallet/contracts.ts) give the original maker
bond a delayed Maker + A path, and paired outputs delayed B + S, B + A, and
S + A paths. Those leaves authorize signers after the delay; they do not require
the Ark payout destinations. A leaf's existence does not prove that Arket has the
material and supported provider path to execute the Bitcoin spend. The direct
Bitcoin dispute executor requires the operator to open recovery for that ruling.

Cooperative cancellation does not require overlapping sessions: the buyer supplies
their refund signature with their own request or acceptance. The second accepted
consent atomically adds the arbiter signature, and the seller can later execute
the saved return. Refund, Ark ruling and independent early-return recipients import
the signed consent and preparation into read-only recovery records. Those records
cannot dispatch a payment. Each early-return leg has its own preparation and observed
completion; an unfinished peer return does not delay an authorized independent return.
After their own confirmed early return, that trader sees a cancelled receipt and can
recover their existing reputation for another offer. The shared trade and the peer's
uncollected contributions remain pending; no input is unlocked by the display status.

For a dispute, the arbitrator allocates seller principal, buyer deposit and seller
deposit separately. Every row splits 100% between buyer, seller and arbitrator using
integer basis points. Largest-remainder rounding runs per contribution, then one SDK
transaction aggregates each recipient's sats. Nonzero final outputs must meet the
330-sat minimum. Return contributions gives the principal to its seller and each
actual deposit to its owner exactly. The arbitrator column is the entire fee; no
ordinary platform fee is added.

A ruling can permit Buyer, Seller or Either trader. Each permitted role has its own
script-compatible signed bundle. SQL commits one winning approval and bundle before
participant signing; a signed selection proof survives lost replies and restore.
The other role cannot start a competing payout. The arbitrator reviews and confirms
the exact matrix, payouts, fee, evidence and permissions before creating signatures.

Source: [allocation and rounding](web/src/trade/terms.ts),
[locked selection](server/internal/httpapi/trade.go),
[selection authentication](web/src/trade/model.ts).

A ruling does not broadcast a transaction. It also cannot replace a missing
participant signature, rewrite an existing script or resurrect a spent input.

Opening a dispute freezes the signed chat boundary. Each participant may
submit one encrypted statement with either the whole frozen chat or none.
The [Nostr guide](docs/nostr-and-authority.md) explains that evidence path.

## 7. Checkpoints and the signatures held back until finalization

The SDK builds one checkpoint transaction for each input, then an Ark
transaction that spends those checkpoint outputs:

```text
original VTXO
    |
    | checkpoint transaction
    v
checkpoint output
    |
    | Ark transaction
    v
recipient VTXOs, plus the protocol anchor
```

A checkpoint output contains the selected cooperative spending branch and
the provider's separate delayed reclaim branch. It is not identical to the
six-branch escrow output.

Arket initially withholds participant checkpoint signatures from the submit
request while retaining them in the encrypted recovery record. Fully signed
checkpoints could otherwise permit an effect before the intended finalize
boundary. The provider's response is checked against the exact saved
transaction before the authorized final phase releases the required material.

PSBT means Partially Signed Bitcoin Transaction. It holds transaction bytes
and signing metadata. Matching a transaction ID alone is insufficient:
validation also checks input values, scripts, selected leaves and signatures.

These checkpoints are Bitcoin transactions, not the same thing as an Arket
"recovery checkpoint", which is a saved application record.

Source: [withholdCheckpoints](web/src/wallet/psbt.ts),
[financial journal](web/src/wallet/financial.ts),
[SDK artifact and patch manifest](package.json).

## 8. The clocks have different purposes

An unfunded offer draft expires after 30 minutes; any reserved funding remains retained.
The separate public timer starts at publication and prevents new matches when it ends,
including while paused. It never returns funds automatically: the maker closes the offer
with the original exact return flow. The chat timer still starts only when payment is ready.


| Clock | Starts or derives from | Meaning |
| --- | --- | --- |
| Payment-and-confirmation window | Coordinator's signed payment-readiness transition | Time agreed for the buyer to send fiat and seller to receive, check and confirm it. Minimum four hours. |
| Escrow CSV delay | Bitcoin confirmation history of the output being spent | Earliest use of that relative-timelock branch with the required pair of signatures. |
| Provider checkpoint reclaim delay | Bitcoin confirmation history of the checkpoint output | When the provider's competing reclaim branch becomes eligible. It is not a delay the trader should automatically wait out. |
| VTXO expiry | Ark round/output terms | Protocol lifetime and renewal/recovery conditions. It does not extend an already-running checkpoint reclaim clock. |
| Request or writer timeout | Transport/session rules | Bounds work or device authority. It does not prove an operation was cancelled. |

The current built-in payment windows are:

| Method class | Default | Maximum |
| --- | --- | --- |
| Instant | 6 hours | 24 hours |
| Regular | 24 hours | 48 hours |
| Slow | 72 hours | 7 days |

The minimum is 4 hours for instant, 24 for regular, and 48 for slow. Regular SEPA always requires at least 48 elapsed hours.
SWIFT uses the signed duration of the operator's configured route. The maker
deposit must cover the public timer, funding window, largest offered chat
window and a 102-hour dispute reserve. An offer with insufficient coverage
stays private and the maker can withdraw the existing bond.

Before fiat payment opens, the coordinator verifies that both deposits and the principal have known Ark lifetimes covering the signed chat deadline plus the dispute reserve. Escrow funding selects the latest-expiring eligible wallet VTXOs first, while ordinary wallet sends keep earliest-expiring selection. When a participant opens a dispute, their wallet also signs a zero-fee batch refresh (`register` proof plus `SIGHASH_ALL | SIGHASH_ANYONECANPAY` partial forfeit PSBTs) back into the same three paired 2-of-3 escrow outputs. A ruling requires at least 48 hours of observed escrow lifetime. On Mutinynet, review estimates the minimum fee from the operator’s current policy before starting a new registration. Opening the dispute authorizes renewal of those inputs for zero sats. When the trader clicks **Approve dispute payment**, the wallet checks whether renewal is due. If Ark requires a fee, it shows the exact fee and wallet change for approval before registration. If renewal already blocks the platform from issuing a ruling, the trader can review that fee in the open case. A saved registration resumes under its original authorization. The case stays open for evidence. A later review checks the original attempt and verifies the three replacement outputs. During planned shutdown the coordinator lets active batches finish within their existing deadline. If it receives the registration ID and the database write fails, it checks the receipt and retries saving that same ID. Either trader can approve another renewal of the current escrow inputs while
the case is disputed. If a ruling is awaiting a trader's approval, the platform
reissues the same award and permitted signers against the replacement inputs.
An accepted payout continues under its existing recovery rules. A lost provider
registration reply can leave a batch pending indefinitely. [Review and renewal](server/internal/httpapi/arbiter.go) · [Durable receipt](server/internal/store/trade.go)

Payment readiness requires a buyer-signed, zero-fee renewal permission bound to the three current contributions. Renewal replaces their outpoints and invalidates the original buyer payout. A replacement buyer payout must spend the observed renewed outputs under the original terms and keeps the original payment report and deadline. Each subsequent quiet-trade renewal retains the participant’s signed authorization and the coordinator’s proof for its replacement outputs, so a restored wallet can trace them back to the original contributions. A returning seller can request arbitration on the renewed locks. A stale registration with an unknown outcome retains its reservation. The signed registration does not authorize deleting an Ark intent.

After a quiet renewal, an unlocked participant wallet verifies the replacement outputs during trade follow-up and signs one free renewal for those outputs. A payment-ready trade that needs a positive fee uses the same exact-fee review as a dispute. Either participant can sponsor it from a separate wallet input. The coordinator rechecks zero-fee eligibility before registration.

The coordinator monitor advances eligible disputed and payment-ready escrows inside the 48-hour renewal window, including when neither wallet is online.

The maker chooses fixed windows in whole hours within the advertised range. Operator configuration can change the advertised policy; accepted
signed terms remain fixed. At the signed deadline the transcript becomes read-only. Expiry does not prove nonpayment. It does not
automatically refund, penalize, invalidate a payment report or block an
otherwise valid seller release.

CSV is a Bitcoin relative timelock. Time-based CSV uses chain median-time-past
rules and encoded units, not the browser's wall clock. Always read the actual
saved script and chain state. Values from one test server are not universal
Ark constants.

A confirmed provider reclaim can invalidate a conflicting descendant spend.
The reclaim delay, marketplace payment window and VTXO expiry are independent.

Source: [window policy](server/internal/market/window.go),
[Bitcoin script verifier](server/internal/bitcoin/scripts.go),
[Bitcoin dispute execution](web/src/wallet/bitcoin-dispute.ts).

## 9. Ordinary wallet contracts are separate

Ordinary wallet outputs use SDK-owned default or delegate contracts.
Their signer rules must be read from those actual scripts, not inferred from
the marketplace escrow. The trader supplies an ordinary wallet signature to
fund an escrow; that does not give the coordinator the wallet key.

The SDK also owns boarding, renewal, cooperative Bitcoin withdrawal and
Lightning claim/refund contracts. Arket checks consent, fees, durable attempts
and shared input exclusions around those public APIs.

Delegated renewal uses previously signed, limited authorization for SDK
delegate contracts. It is not permission to renew arbitrary trade escrows or
send funds to arbitrary recipients. Turning it off stops new authorizations,
not ones already signed. Current automatic maintenance permits zero deduction;
a different fee needs review.

A completed Ark payment is not necessarily a new round or Bitcoin confirmation.
There is no universal "instant" settlement or guaranteed zero fee. The current
network, provider and operation determine the path and wait.

Source: [SDK connection](web/src/wallet/ark.ts),
[maintenance](web/src/wallet/sdk-maintenance.ts),
[Lightning](web/src/wallet/lightning.ts),
[withdrawal](web/src/wallet/withdrawal.ts).

## 10. What is enabled and what remains limited

Ordinary Ark arbitration remains enabled for eligible escrows. On both networks, the operator can open Bitcoin recovery for the current unsettled ruling. An eligible trader selects the Bitcoin branch and hands the verified payout to the coordinator.

The separate swept-escrow investigation proved provider acceptance of a
registration, not payout settlement. After a lost registration reply, the
pinned SDK cannot recover the required provider intent UUID through its
supported path. Recovering that UUID alone also would not restore the original
random MuSig signing session.

The original authorizations, pending registration and input exclusions remain
retained. There is no supported application path that automatically turns
that failed Bitcoin authorization into a fresh cooperative settlement.

The recovery phrase restores derived keys. It cannot recreate missing signed history, a lost one-time
signing session or an output that has already been spent. Recovery depends on the saved transaction
material and what the provider and blockchain can still execute. Confirming a registration alone does
not establish that the payout settled.
