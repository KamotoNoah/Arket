# Escrow contracts and the trade lifecycle

[The system map](docs/system-map.md) shows where the wallets and services run.
[The Nostr guide](docs/nostr-and-authority.md) covers the messages they exchange.

[ARCHITECTURE.md](ARCHITECTURE.md) defines trade policy.

## 1. The people and their keys

| Name used here | Responsibility |
| --- | --- |
| Buyer, B | Sends fiat outside Arket and receives Bitcoin. |
| Seller, S | Supplies Bitcoin and confirms receiving fiat. |
| Arbitrator, A | Reviews disputes and co-signs authorized transactions, including release after verified renewal. The combined Arket coordinator/arbitrator service holds this authority. |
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

The buyer's signed **I've sent** report can also authorize the same distribution
after escrow renewal. It cannot prove fiat receipt or move escrow funds alone.

Source: [keys.ts](web/src/wallet/keys.ts), [signed-byte formats](api/signing.md),
[trade.ts](web/src/wallet/trade.ts).

## 2. What the escrow contract actually is

The [Arkade compiler build](scripts/compile-contracts.mjs) gives the wallet and
coordinator the same three policies. The wallet SDK builds the transactions.

| Program | Where the rules apply |
| --- | --- |
| [Offer.ark](contracts/Offer.ark) | The maker's publication deposit. Its Taproot branches enforce signatures and time locks before pairing. |
| [Escrow.ark](contracts/Escrow.ark) | The taker's contribution from funding and the maker's contribution after pairing. Each output uses the six signing paths below. |
| [Release.ark](contracts/Release.ark) | Local checks in the wallet and coordinator for both ordinary and renewed sale payouts. No extra spending branch is installed. |

The [two escrow outputs](docs/adr/0001-separate-escrow-contributions.md)
have distinct outpoints. Each trader can recover an eligible return without
the other trader online. Settlement spends both. The signatures bind exact
transactions, while the wallet and coordinator compare them with the signed
trade terms. The provider participates in Ark spends without running the
local release program.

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

See [escrow contract binding](web/src/wallet/contracts.ts),
[tradeInputs and payout validation](web/src/trade/model.ts),
[Go validation](server/internal/market/funded.go).

## 3. Why the maker's first deposit has a different contract

At publication, the taker does not exist yet. The maker's deposit therefore
has three standard spending paths.

| Path | Required signatures |
| --- | --- |
| Normal online spend | Maker + A + P |
| Online spend after the signed latest match time plus funding window | A + P |
| Direct Bitcoin spend after its CSV delay | Maker + A |
| Optional automatic pairing before the cutoff | A + P using the maker’s permit and the operator-checked program |

`pair_bond` authorizes moving the deposit into the paired contract.
A buyer can authorize that step at publication and include it in a seller’s take.
A buyer-maker moves the same amount. A seller-maker adds wallet inputs for
the sale and receives any spendable change at the agreed address. The wallet
owner and provider sign the added inputs for manual funding.

**The publication deposit is the exception to the trader-signature rule.**
After its fixed timeout, A and P can spend that output without a new maker
signature. The script checks the time and signers. Arket checks entitlement.
An expired, unmatched offer qualifies for a full return. A missed maker
deadline can instead lead to a separately admitted penalty. The timed branch
cannot spend the taker's output, the seller's wallet reserve or either paired
output.

The penalty follows the signed schedule. By default, the penalty for a full
fill equals the maker’s deposit. For a partial fill Arket scales it by the
accepted fiat fraction, rounds down, and keeps the penalty at least 660 sats
while leaving at least 330 sats of maker change. A voluntary early maker
cancellation uses the same calculation.

## 4. Where the money goes

Two outputs hold three accounting contributions. The seller’s output combines the sale amount and the seller’s deposit.

| Contribution | Who supplies it | Amount |
| --- | --- | --- |
| Maker deposit | Maker | Signed percentage (default 5%) of the offer's maximum, fixed in sats at publication. |
| Taker deposit | Taker | Signed percentage (default 5%) of the accepted Bitcoin amount. |
| Sale principal | Seller | The accepted Bitcoin amount. |

Currency-priced offers show an approximate sat amount until acceptance. The
taker accepts a fresh signed rate, the maker's premium and an exact amount.
A positive premium raises the Bitcoin price above market; a negative premium
lowers it. Both roles use the same rule. The premium is part of the price,
separate from trading fees, and both participants sign it. That fixes the trade's
sats. Later price changes do not reprice it or change the original maker deposit.

Normal completion returns each deposit minus that participant's signed trading fee.
The [default schedule](market.example.jsonc) charges 0.5% of the accepted principal for the maker and 1% for the taker. The wallet and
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

The maker posts a deposit first. The taker funds one output. Pairing secures
the maker’s side, sometimes in the same transaction. An eligible automatic
buy offer can go directly from `listed` to `funded` at match. In either path
the buyer’s wallet checks escrow and signs the exact payout before the buyer
sends fiat.

### Step 1. Create and publish the offer

The maker chooses the side, payment methods, currency amount or range, premium
and timing within the market's limits. After reviewing the terms, they confirm their trade persona to create an
unfunded draft. A separate approval locks the publication deposit. Their persona
signs the exact market terms.

Mandatory marketplace standing admission happens before funding. A new
participant uses the explicit New state under the same rules as everyone else.

The SDK funds the publication deposit from the maker's wallet. The wallet
saves the exact operation before dispatch. The Go service
checks scoped execution authority and retains the encrypted recovery record.
It forwards the authorized SDK submit/finalize requests to the Ark provider.

**Automatic funding.** The app selects it by default for a new fixed-amount
sale. The seller can choose **Advanced → Manual funding**.

For a 100,000-sat quote with a 110,000-sat limit, only the 5,000-sat deposit
locks at publication. A spendable sale output covers the limit plus at
least 330 sats for change. The unlocked wallet can create it at publication,
prepare it after a top-up or share one from another offer. Each permission
covers one exact deposit and sale output. Only one match can reserve that
output. A second match keeps its manual funding option and deadline. See the
[offline funding policy](api/signing.md#automatic-maker-pairing).

The browser and coordinator check the exact Ark funding output. The coordinator
lists the offer only if the deposit has enough lifetime. Otherwise it stays
paused. The maker can pause, resume or withdraw an unmatched listing. Pause,
match and withdrawal compete under the same row lock.

At expiry the maker can withdraw the deposit or renew the offer at the current
price. If the required deposit is exactly unchanged, the maker can transfer it
directly to a fresh contract. Publication still requires verified coverage.
Otherwise the maker withdraws first and reviews a new deposit. Relisting
creates a new generation and clears the previous seller reserve approval.

### Step 2. Accept the offer

The taker reviews the exact amount, rate, fees, window and trade persona.
The maker can be offline when the contribution is funded and matched.
When the taker confirms funding, their persona signs the acceptance and the required standing
declaration. Confirmation may reuse
an SDK payout address prepared during review; preparation admits no participant or funds.
The buyer taking a sale locks one deposit. The seller taking a buy offer locks
the deposit and the full sale in one output. The worker prepares the exact
contribution and a payer-signed full return. The coordinator
admits the standing declaration and retains the encrypted checkpoint before the scoped
writer can submit the SDK transaction.

**Joint funding.** For an automatic buy or fixed sell offer, a taker using
eligible wallet inputs can fund both sides in one Ark transaction. Output 0
holds the maker’s contribution and output 1 holds the taker’s under the
same escrow script. Each includes a deposit. The seller’s also includes
the principal. The maker’s permit covers the publication deposit and,
for a fixed sale, the original sale output from that publication. The
taker signs every additional input. Each party receives their own change.
Shared or later sale funds require separate pairing. Older deposits and
ineligible inputs keep the separate funding and pairing steps.

Both wallets can reconstruct the transaction from the maker’s permit and
the [signed take](api/signing.md#automatic-maker-pairing), even after the
escrow renews. If the transaction settles too late for a valid match, a
separate taker-signed return pays both contributions back in full. The
coordinator must verify the return before closing that offer as `withdrawn`.
When both traders sign `directFunding.readyOnJoint` and the transaction
funds both sides, the taker includes a zero-fee renewal approval for both
final outputs. The same commit records the verified match and opens the
payment and chat windows, even while the maker is offline. Neither
trader can cancel alone. The funding deadline still
governs when disputes can open, with no automatic compensation for a late
buyer approval.

Match independently verifies both contributions in one bounded provider read.
Under the offer row lock, the coordinator rechecks remaining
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
For a losing funded take, the coordinator can submit the payer's preapproved
full return with the arbitrator and Ark provider. The payer can recover the original consent
and phases on a fresh profile without the maker or winning taker online.

When readiness still needs the buyer’s approval, the state becomes
`matched`. Both traders can write. The buyer's messages go through immediately.
The seller’s encrypted messages stay private until the payment window opens.
They expire at the funding deadline. Leaving `matched` for any reason other
than payment readiness discards them. A cancellation request preserves the
previous state's shared chat permissions and deadline. **Wait for the wallet
to verify escrow and the payout before sending fiat.**

### Step 3. Secure the matched trade

The seller-taker’s single output already contains the deposit and principal. With manual pairing, the buyer’s wallet verifies the winning take and pairs the deposit after unlock.

The app defaults to automatic pairing for eligible buy offers. The buyer authorizes the
same-value deposit move while offline. For separate funding and older
offers the buyer must still approve the payout before the funding deadline. If they miss it, the seller’s signed
return covers their full contribution. A separate seller signature covers
the agreed penalty on the paired deposit. Arket enforces the deadline on
that spend because the paired escrow has no publication timelock.

For an eligible automatic sale, the coordinator uses the maker's signed
permission to pair the deposit and exact principal at match. The Ark operator
checks the program on both inputs. Once the funds are ready, the seller
can stay offline. If the buyer accepts earlier, the price exceeds the cap
or the approved output has been spent, the seller must fund
manually before the same deadline. Arket cannot substitute other wallet funds.

The coordinator retains the signed transaction, checkpoints and pending
proof for recovery. Either trader can record the paired output once Ark
reports it. The seller still checks payment and decides when to release.

If the funding window ends without an accepted pairing, the taker can
recover their full contribution using the taker and arbitrator signers with the
Ark provider. The return spends only the taker's output. The coordinator
records the separate maker penalty at claim admission and can settle it
once the publication bond matures. At publication, the wallet and coordinator
require the full reserve beyond both the payment coverage deadline and the
signed maker timeout. A longer draft can put the timeout last.

If the taker's contribution has expired, the taker can sign a batch return
to their original address. Until the provider sweeps the input, the batch still
requires its connector and signed forfeit. The coordinator verifies the full amount and the
retired input independently. If the provider already swept the maker deposit,
the penalty may remain pending. This does not block the taker's own return.

Once the coordinator accepts the signed pairing it immediately starts
[executing the exact transaction](server/internal/httpapi/pairing_recovery.go).
The maker can disconnect. A monitor sweep can resume interrupted work after
30 seconds. Submission requires an empty pending lookup and fresh evidence
that the original inputs remain spendable. The coordinator verifies the
operator's response before sending the approved checkpoints and saves the
operator signatures for the maker's independent verification. After a
successful finalization, retries only check for the output. Completion requires
observation of the exact output, including after a lost finalization reply.
If another confirmed spend of a seller wallet input makes the pairing
impossible, the taker can use the original timeout process once the coordinator
verifies the conflict, the intact maker deposit and the absence of a pending pairing.

Arket verifies the actual output references, scripts, values and eligibility.
The coordinator's "funded" label cannot substitute for those observations.

### Step 4. The buyer pre-signs the exact normal payout

The buyer's wallet prepares the exact payout, its two checkpoints, the
pending-transaction lookup proof and, unless the seller already supplied
it at match, a zero-fee renewal approval for both inputs. The buyer can sign the payout locally while pairing finishes.
A buyer taking a sale can use the seller's signed pairing transaction ID
to predict output zero. The wallet keeps this signature in memory and only
uses it if the verified terms and both observed outputs match. The coordinator
checks the paired outputs before admitting the payout.

The browser durably saves this authorization before disclosing it. The
`payout` command carries it to the coordinator, which checks the expected
inputs, outputs and buyer signatures.

The buyer has authorized a particular payment to their wallet and the agreed
deposit/fee outputs. They have not given a blank cheque to the seller.
The seller's signature and provider participation are still missing.

Normally the accepted payout sets `funded` and records the signed timing
proof. When the joint match already opened the window, the buyer attaches
the first payout with `replace_payout`. This preserves the original clocks
and is also available after an early payment report. Release still needs
the buyer’s payment report and either an exact payout or a verified renewal.

### Step 5. Exchange instructions and report payment

Once the trade is funded, the traders use encrypted chat to exchange payment details. The buyer pays the seller outside Arket using the method in the offer.

A seller can approve a private message for this trade during the funding
review. The same device can send it while unlocked once the payment window
opens, provided both payment and chat are still open. The wallet binds this
permission to the seller's signed contribution. The coordinator sees a signed
`fundedOnly` flag alongside the encrypted message and checks the current state
and both deadlines before accepting it. Remembering the text for a payment
method and currency grants no permission to send it again.

The buyer chooses **I've sent** and signs a `paid` command. The coordinator records
`payment_sent`. The seller still needs to check their own account.

Every payment report includes `renewedRelease`.
The digest binds the network, coordinator, policy, compiled release policy
code hash, trade, funding generation,
payment readiness time, seller, both original outpoints and the ordered
amounts and destination scripts for the buyer, seller and fees. The buyer thereby
approves the same distribution if renewal changes the inputs. This approval
uses the buyer's persona key and supplies no Bitcoin spending signature.

### Step 6. The seller confirms receipt and releases

After checking the full payment, the seller's persona signs `release`. The
wallet verifies this consent before adding the seller's Bitcoin signatures.
Both paths use the same [release policy](contracts/Release.ark). It checks the
version, locktime, input sequences, both escrow contributions behind the
checkpoints, all three payouts and the zero-value anchor.

- **Current buyer-signed payout (B + S + P).** The seller references the saved
  payout by its Ark transaction ID (`operation`) and `payoutDigest`. The digest
  is SHA-256 over a JSON array containing `arket.release.v1` followed by the
  unsigned transaction IDs for the Ark payout, its two checkpoints in order
  and the proof used to look up a pending transaction. This
  avoids sending the buyer's PSBTs again. The wallet still checks the exact
  inputs, outputs, spending branches and signatures.
- **Renewed inputs with the buyer's signed payment approval (S + A + P).**
  If the original payout no longer applies and there is no current buyer-signed
  payout, the seller sends the exact replacement payout, checkpoints and proof
  with the same `renewedRelease` digest. The coordinator and wallet verify both
  signed commands, every renewal and the unchanged distribution. The
  arbitrator co-signs through the existing seller branch. No ruling or second buyer
  signature is needed. The seller and provider must still sign.

These approval checks run in the [coordinator](server/internal/market/renewed_release.go)
and [wallet](web/src/trade/model.ts). The provider receives an ordinary
two-input transaction. The Bitcoin script enforces the selected
signers. It cannot check a payment report or a bank balance.

The executing wallet verifies the provider response and saves the exact
submission and final checkpoints. It signs `prepared` and `complete` and
sends them with finalization. The coordinator commits the exact preparation
before calling Ark and checks the outputs before recording completion.
The wallet independently verifies the receipts and outputs. Either party
can recover after disconnecting. The buyer can be offline throughout.

On reopening or phrase restore, the buyer recovers the saved preparation,
including for completed trades. Ordinary release also requires the buyer's
encrypted authorization for that transaction. For **S + A + P** release after
renewal, the buyer's wallet can import the replacement transaction after
verifying its signed preparation, renewal history and both traders' approvals.
It stores a recipient record that cannot initiate a payment. Recovery saves the
final phase and independently observes the outputs without signing or submitting
again. Until the recipient retains a copy, recovery depends on coordinator
retention and availability. The phrase alone cannot recreate missing transaction
material. See [trade recovery](web/src/wallet/trade.ts) and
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

Source for this sequence:
[trade-runtime.ts](web/src/wallet/trade-runtime.ts),
[financial.ts](web/src/wallet/financial.ts),
[writer.ts](web/src/wallet/writer.ts),
[writer execution](server/internal/httpapi/writer_execution.go),
[trade transitions](server/internal/httpapi/trade.go).

### Every state a trade can have

The store checks each transition under the trade-row lock. Provider observation
remains separate from the locked commit.

| State | Entered by | Left by | What it means |
| --- | --- | --- | --- |
| `draft` | Maker `draft`, including a fresh offer generation | Publication or observed deposit rollover → `listed` or `paused` | Funding can be reserved here. Only an unfunded, unreserved draft can be discarded. |
| `listed` | Publication, rollover or resume | Pause, funded match, withdrawal or expired-offer renewal | Publicly matchable until the public timer ends. |
| `paused` | Maker pause, insufficient coverage or a swept automatic return awaiting maker action | Resume before expiry, withdrawal or expired-offer renewal | Hidden from the market. The deposit stays locked. |
| `matched` | The winning taker's `match` | Buyer `payout` → `funded`, `cancel` → `cancelling`, `cancel_early` → `refunding`, or eligible `dispute` → `disputed` | `pair_bond` authorizes the maker's contribution. `complete` records the observed pairing. Payment awaits the buyer's payout approval. |
| `funded` | Verified joint `match` under the new terms or accepted buyer `payout` | `paid` (buyer) → `payment_sent`; `cancel` → `cancelling`; `dispute` → `disputed` | Payment-ready. The payment window runs and both traders can chat. |
| `payment_sent` | `paid` (buyer) | `release` (seller) → `releasing`; `cancel` → `cancelling`; `dispute` → `disputed` | The buyer reports fiat sent; this is not bank proof. |
| `releasing` | `release` (seller) | `complete` → `completed`, after the payout's exact Ark observation | The seller approved; the payout is being finalized. |
| `completed` | `complete` | Nothing; terminal | The normal payout is observed. |
| `withdrawing` | Maker `withdraw` or timed return of an expired unmatched deposit | Verified return → `withdrawn`. A confirmed sweep before automatic registration can restore `paused`. | The deposit return is being finalized. |
| `withdrawn` | Observed withdrawal or full joint return before matching | Ends this offer generation. An expired offer can be renewed in a fresh generation. | The full maker deposit is back. |
| `cancelling` | Either trader's `cancel` from `matched`, `funded` or `payment_sent` | `decline` or `retract` → previous state, `refund` → `refunding`, or `dispute` → `disputed` | An observed renewal retires an unaccepted cancellation proposal and restores the prior payment state. |
| `refunding` | Peer `refund` or unilateral `cancel_early` | All required returns observed → `refunded` | Each early return can complete independently. A maker timeout also requires the separate penalty settlement. |
| `refunded` | Observed returns | Terminal | All authorized returns are observed. |
| `disputed` | After the funding deadline, either trader can use `dispute` from a secured `matched`, `funded`, `payment_sent` or `cancelling` trade | Ark acceptance or Bitcoin settlement authorization → `adjudicating` | Chat is frozen. Evidence, ruling and Bitcoin branch selection keep the case here. |
| `adjudicating` | Ark `accept_ruling` or authorized `bitcoin` | Observed completion → `resolved`. A permitted renewal before Ark execution → `disputed`. | Only the selected trader can execute the award. |
| `resolved` | `complete` | Nothing; terminal | The ruling's Ark payout is observed, or its Bitcoin payout is confirmed. |

The taker can preapprove `cancel_early` if the maker misses the
[pairing deadline](ARCHITECTURE.md#funding-deadline-and-returns).
If the maker cancels before payment readiness, the coordinator can also
execute the taker's separately approved return. Neither permission extends
to the maker's funds.
`prepared` commits the payout preparation inside `releasing`, `refunding` and
`adjudicating` without changing the state, and `chat` never changes it.

Source: [market transitions](server/internal/market/transition.go),
[command orchestration](server/internal/httpapi/trade.go),
[state CHECK](server/internal/store/schema.sql),
[availability rules](server/internal/market/command.go),
[early-cancellation rules](server/internal/market/early_cancel.go).

## 6. Other ways a trade ends

**Unmatched offer.** The maker can withdraw from either a listed or paused
offer. After the signed timeout the coordinator can return an expired,
unmatched deposit with the maker offline if the output remains usable.
If the provider confirms a sweep before that operation registers and no
pending transaction exists, the offer stays private and the maker can
authorize a batch withdrawal.

**Independent returns.** A recoverable publication deposit, losing take,
winning taker's timeout return or non-cancelling peer's contribution can use
a signed zero-fee batch. The owner and arbitrator authorize only that
contribution. The coordinator checks that the batch retired the original
input and returned the full value to the agreed wallet. A cancellation
penalty cannot be bypassed through this route.
[Return authorizations](api/signing.md#early-cancellation-and-independent-returns).

### Spend-path audit

`B` = buyer, `S` = seller, `A` = Arket arbiter, `P` = Ark provider. The table
lists transaction signers and economic outputs. For Ark payout transactions,
[`ValidatePayout`](server/internal/market/funded.go) also requires the exact SDK
anchor, checkpoint bindings and selected input leaves. Amounts are integer sats;
a matching total does not make different destination scripts interchangeable.

| Spend | Exact input → authorized outputs | Signers and where to check |
| --- | --- | --- |
| Pair maker bond with the maker’s wallet | The buyer-maker moves the full deposit. The seller-maker combines the deposit and wallet funds into one output for deposit plus principal. Any change goes to the maker’s signed address. | Maker + A + P on the deposit. Wallet owner + P on added inputs. [Signing](web/src/wallet/trade.ts) · [Verification](web/src/trade/model.ts) · [Coordinator](server/internal/market/mixed_pairing.go) |
| Pair maker bond with advance approval | The buyer’s deposit moves unchanged. For a fixed sale, the deposit and approved sale output fund the deposit plus principal, with change to the seller’s signed address. | A + P using the maker’s permit. [Program](contracts/OfflinePairing.ark) · [Approval](api/signing.md#automatic-maker-pairing) |
| Fund both sides at acceptance | The previous transfer includes the taker’s funds. Maker escrow comes first, taker escrow second, then each party's change. A joint return pays both sides in full if the funded match fails. | A + P using the maker’s permit on the maker inputs. Taker + P on the added inputs. [Wallet](web/src/wallet/joint-funding.ts) · [Coordinator](server/internal/market/joint_funding.go) · [Return](server/internal/market/joint_return.go) |
| Normal release | Both paired locks → buyer's script: principal + buyer bond − buyer fee; seller's script: seller bond − seller fee; coordinator's fee script: both fees. | B + S + P. Buyer signs first; seller signs the saved transaction after confirming fiat receipt. [Output and signature checks](server/internal/market/funded.go); [same-total wrong-recipient test](server/internal/market/funded_test.go); [wallet signing and recovery](web/src/wallet/trade.ts). |
| Release after verified renewal | Both replacement locks → the same amounts and recipients as normal release, including both fees. A verified provider key change also updates the receiving scripts. | S + A + P. The buyer's signed payment report and the seller's exact proposal must agree. [Coordinator checks](server/internal/market/renewed_release.go) · [Wallet signing and recovery tests](web/src/wallet/renewed-release.test.ts) |
| Dispute payout | Both paired locks → buyer, seller and arbiter scripts with the exact sats derived from the signed allocation matrix; omit zero awards. | Selected trader + A + P. The other trader cannot replace the selected executor, even if both were eligible. [Ruling verification](server/internal/market/dispute.go); [competing approvals](server/internal/httpapi/trade_test.go); [wallet branch tests](web/src/wallet/dispute.test.ts). |
| Unmatched withdrawal | Original publication deposit → full value to the maker's script. | Maker + A + P, or A + P for the [timed return](server/internal/market/maker_penalty.go). |
| Losing take or maker timeout | Taker output → full contribution to the taker's script. | Taker + A + P. [Losing take](server/internal/market/take.go) · [Timeout claim](server/internal/market/early_cancel.go) |
| Maker penalty | Unpaired deposit → signed penalty split between taker and platform, with any remaining change to the maker. | A + P after the publication timeout. [Claim checks](server/internal/market/maker_penalty.go) |
| Early cancellation | One output per trader. The cancelling side returns any principal intact and divides the agreed penalty between peer and coordinator, returning any unused deposit. The peer recovers their contribution separately. | Each return requires its owner + A + P. [Checks](server/internal/market/early_cancel.go) · [Tests](server/internal/httpapi/early_cancel_test.go) |
| Cooperative cancellation | Observed original locks only → one return per funded owner, summing that owner's observed contributions. | Both traders approve exact returns; paired inputs use B + S + P, and any unpaired maker bond also needs A on its input. [Output and leaf checks](server/internal/market/funded.go); [matched-subset tests](server/internal/httpapi/trade_test.go) (`TestMatchedCancellationReturnsOnlyObservedContributions`). |
| Free renewal | Both locks → the same two escrow scripts and values at new outpoints. | One trader + A sign the registration and forfeits. P executes the batch. [Wallet](web/src/wallet/trade.ts) · [Coordinator](server/internal/market/dispute.go) |
| Sponsored renewal | Both locks and one wallet VTXO → the same two escrow outputs plus change to the payer's input script. | The sponsoring trader and A authorize renewal. The sponsor also signs the wallet input covering the exact fee. P executes the batch. [Fee review](web/src/wallet/trade-runtime.ts) · [Batch receipt](server/internal/store/trade.go) |

If an accepted Ark ruling needs renewal before the writer has recorded a
payout operation, the selected trader can authorize a renewal of both
locks. The coordinator fences the old payout before starting the batch. The
renewed payout keeps the award and executor and requires fresh consent to its
new inputs. Payouts with unresolved dispatch remain on their exact recovery
path. See [renewal admission](server/internal/httpapi/trade.go) and the
[dispatch fence](server/internal/store/trade.go).

**Without P:** none of the fast Ark spends above can finish on their fast leaf.
The [generated Taproot leaves](web/src/wallet/contracts.gen.ts) give the original maker
bond a delayed Maker + A path, and paired outputs delayed B + S, B + A, and
S + A paths. Those leaves authorize signers after the delay; they do not require
the Ark payout destinations. A leaf's existence does not prove that Arket has the
material and supported provider path to execute the Bitcoin spend. The direct
Bitcoin dispute executor requires the operator to open recovery for that ruling.

Cooperative cancellation can happen across separate sessions. The buyer signs
the refund with their request or acceptance. The arbitrator adds a signature
only for a still-unpaired publication deposit. The seller can then execute
the saved return. Recipients of refunds, Ark rulings, independent early returns
and seller/arbitrator releases after renewal import the signed approvals and
preparation into read-only recovery records. Those records
cannot dispatch a payment. Each early-return leg has its own preparation and observed
completion; an unfinished peer return does not delay an authorized independent return.
After their own confirmed early return, that trader sees a cancelled receipt and can
recover their existing reputation for another offer. The shared trade and the peer's
uncollected contributions remain pending; no input is unlocked by the display status.

For a dispute, the arbitrator allocates seller principal, buyer deposit and seller
deposit separately. Each row divides 10,000 basis points among the buyer, seller
and arbitrator. Largest-remainder rounding runs per contribution, then one SDK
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
submit one encrypted statement with either the whole frozen chat or none
during the next 24 hours. The arbiter can rule once both statements arrive
or the deadline passes. The ruling binds the reviewed statement IDs and,
if neither trader submitted a statement, the exact deadline.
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

The public listing clock, funding deadline and deposit timeout can all end at
different times. Under the [default market settings](market.example.jsonc)
an unfunded draft lasts 30 minutes. An existing funding reservation survives
draft expiry.

| Clock | Starts or derives from | Effect |
| --- | --- | --- |
| Public listing | Publication plus the chosen duration, capped at the signed latest match time | The default is 24 hours. Pausing keeps the clock running. Expiry closes matching and leaves the deposit locked until a return or rollover settles. |
| Maker funding | Actual match time plus the signed funding window | New pairing closes at the deadline. An accepted pairing can still complete. A taker can claim a missed pairing, or either trader can open a dispute once both outputs are secured. |
| Publication deposit timeout | Latest permitted match time plus that same funding window | A + P can use the timed branch for an unmatched return or an admitted penalty. The taker's own timeout return can proceed earlier. |
| Payment and confirmation | Signed payment readiness | The buyer sends fiat and the seller checks receipt. A missed deadline proves neither payment nor default. Reporting and release remain possible. |
| Chat | Same readiness time, even if messages started earlier | Chat closes at the agreed deadline, which defaults to the payment deadline. Dispute or closure can freeze it earlier. |
| Escrow expiry | Earliest expiry of the actual Ark outputs | Determines when renewal may be needed. Renewal leaves the payment and chat clocks unchanged. |
| Bitcoin delays | Confirmation history of each output | The escrow exit and provider checkpoint reclaim have independent relative delays. Renewing an Ark output cannot reset an existing reclaim clock. |
| Request or writer timeout | Transport or device lease | A timeout leaves any uncertain spend reserved. |

The fastest method offered sets the funding choices. The payment method the
taker selects determines the payment window. These are the built-in defaults.

| Method class | Funding default | Payment default | Payment range |
| --- | --- | --- | --- |
| Instant | 2½ hours | 6 hours | 4–24 hours |
| Regular | 3 hours | 24 hours | 24–48 hours |
| Slow | 3 hours | 72 hours | 48–168 hours |

Regular SEPA requires at least 48 hours. SWIFT follows the signed route.
The maker deposit must cover the listing, funding window, longest offered
payment or chat duration and dispute reserve. At match the coordinator
checks coverage for the selected method. At readiness both outputs must
still cover the later deadline plus the reserve, normally 102 hours.
The wallet prefers longer-lived funding inputs for escrow.

### Renewal while a trade is open

- **Permission.** The taker signs a zero-fee renewal at an immediately
  ready joint match. Otherwise the buyer signs it with the initial payout. An opening dispute supplies a new permission for that pair.
  The trader signs the registration, partial forfeits and expiring proofs
  for queue lookup and cancellation. The arbitrator co-signs. The provider
  executes the batch.
- **Timing.** The coordinator can use a saved free permission within
  48 hours of the earliest expiry, or for recoverable swept outputs.
  Both traders can be offline for that batch. A ruling needs at least
  48 hours of observed escrow lifetime.
- **Provider rotation.** An unlocked participant can authorize an earlier
  renewal to a pinned successor while Ark still accepts the old key. Both
  escrow scripts and the receiving scripts change only the provider key.
  [Wallet checks](web/src/trade/model.ts) · [Coordinator checks](server/internal/market/rotation.go).
- **Continuity.** Arket verifies that the recorded batch retired both inputs
  and recreated both amounts under the approved scripts. A renewal clears obsolete payout
  signatures and retires any pending cancellation proposal. The original
  deadlines and any signed payment report survive.
- **Next approval.** Each replacement pair needs a new signature. Either
  unlocked wallet can verify eligible replacements and approve the next
  free renewal in the background. An already selected award requires the
  selected trader's explicit review.
- **Fees.** The coordinator rechecks the provider's policy. Any charge
  requires a separate wallet input and approval of the exact fee and change.
  A verified fee change can retire an unstarted approval. After an interrupted
  registration, the same reservation stays in place until the original
  batch completes or [queue recovery](server/internal/httpapi/renewal_recovery.go)
  establishes that signing cannot complete and clears the stale request.

Before the payment report, the buyer's wallet can sign a replacement payout.
After the report the seller can follow [Step 6](#step-6-the-seller-confirms-receipt-and-releases)
with the buyer offline. The coordinator retains the signed authorizations
and replacement proofs for verification after restore.

[Window policy](server/internal/market/window.go) ·
[Renewal review](server/internal/httpapi/arbiter.go) ·
[Batch receipts](server/internal/store/trade.go) ·
[Replacement proofs](api/signing.md#renewal-consent-and-replacement-proof)

### Bitcoin delays

Time-based CSV uses chain median-time-past and encoded units. A confirmed
provider reclaim can invalidate a conflicting descendant spend. Check the
actual script and chain state before relying on a delayed branch.

[Bitcoin script verifier](server/internal/bitcoin/scripts.go) ·
[Bitcoin dispute execution](web/src/wallet/bitcoin-dispute.ts)

## 9. Ordinary wallet contracts are separate

New trade payouts use the SDK’s default receiving contract at a fresh HD address.
Ordinary funding inputs and change can also use executor renewal contracts or
delegated outputs discovered from an existing Ark wallet. The SDK checks the
signer against each script. The trader signs the funding transaction locally
and keeps the wallet key.

The SDK also owns boarding, renewal, cooperative Bitcoin withdrawal and
Lightning claim/refund contracts. Arket checks consent, fees, durable attempts
and shared input exclusions around those public APIs.

Offline renewal authorizes the executor to return eligible ordinary funds
to the wallet during a 30-minute window with a 1,000-sat cap per renewal.
Turning it off stops new registrations. Existing authorizations retain their
terms. The wallet’s own automatic maintenance requires zero deduction.
Trade escrow renewal requires separate approval for its exact outputs.

A completed Ark payment is not necessarily a new round or Bitcoin confirmation.
There is no universal "instant" settlement or guaranteed zero fee. The current
network, provider and operation determine the path and wait.

Source: [SDK connection](web/src/wallet/ark.ts),
[maintenance](web/src/wallet/sdk-maintenance.ts),
[Lightning](web/src/wallet/lightning.ts),
[withdrawal](web/src/wallet/withdrawal.ts).

## 10. What is enabled and what remains limited

Both supported networks allow ordinary Ark arbitration. The Arket operator
can open Bitcoin recovery for a specific unsettled ruling. An eligible
trader selects that branch, reviews the transaction and fees, and hands the
verified payout to the coordinator. Completion needs the required signatures,
transaction history, usable delayed inputs and Bitcoin confirmation.

A phrase restores keys. Recovering an interrupted operation also requires
the signed history and any necessary provider records. A lost renewal
registration reply can usually be recovered before private signing shares
leave the coordinator. Recovering the intent ID alone cannot reconstruct a
lost one-time MuSig signing session. Arket keeps the original authorization
and input reservations while the outcome is uncertain.
Standalone recovery without Arket remains outside the supported workflow.
