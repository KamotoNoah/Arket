# System map and responsibilities

For the trade walkthrough, see the [reading guide](README.md). [Architecture](../ARCHITECTURE.md)
defines the wallet and coordinator rules.

## 1. Where each part runs

```text
Trader's browser
  React screens
       |
  unlocked wallet worker
       |-- Arkade SDK --------> Ark provider / indexer
       |-- swap SDK ----------> Lightning solver services
       |-- Bitcoin adapters --> Bitcoin data / transaction services
       |
       |-- Nostr channel -----> relay(s) -----> Arket Go service
       |                                      |-- PostgreSQL
       |                                      |-- arbitrator authority
       |                                      |-- checked trade dispatch
       |                                               |
       |                                               v
       |                                          Ark provider
       |
       |-- recovery outbox ---> recovery relay(s)

Arbitrator's browser
  case review / signed decisions
       |-- Nostr channel -----> Arket Go service
       |-- saved packages ----> recovery relay(s) ---> recipient's worker
```

Ordinary payments and market trades use the same SDK wallet. The SDK executes ordinary payments. For
trade contributions and payouts, Arket also checks the device’s authority for that trade and records
the command before submission.

On a cold welcome or locked screen, the client checks for an encrypted vault envelope
without starting the financial worker. The network label is display-only metadata from
`/service.json`; the worker still validates coordinator configuration before provider use.
After a reload, eviction or reopen within the idle deadline, the saved-session module
checks the device ticket before the wallet client sends the sealed capsule to the worker
and again before it publishes the unlocked state. The worker opens the capsule and
reacquires the local writer lock. A second tab can ask an idle unlocked tab to yield
that lock. It reopens any saved trade destination through an
authenticated read. The lock timeout applies to both the live and continued session.
The last validated network configuration, balance snapshot, public listings, and
encrypted recent activity and owned trades can render before the route answers; live
reads replace those display projections. [Wallet client](../web/src/wallet/client.ts) ·
[Saved session](../web/src/wallet/reload-session.ts)

| Component | Owns | Why it exists |
| --- | --- | --- |
| React UI | Reviews, input, progress and receipts | Lets the user understand and approve an exact action. It is not the financial state owner. |
| Browser worker | Unlocked session, key use, SDK instances and command routing | Keeps signing and background work under one session owner across screens. |
| Arkade SDK | Ordinary wallet selection, transaction construction, signing interfaces, protocol storage, settlement and resumption | Avoids a second wallet engine inside Arket. |
| Arket trade runtime and financial journal | Market consent, exact trade attempts, recovery records and scoped execution | Binds SDK operations to this trade's agreed terms. |
| Shared input exclusions | Reservations for trades and uncertain operations | Prevents wallet sends, swaps and maintenance from selecting conflicting inputs. |
| Go coordinator | Market rules, actor authorization, revisions, receipts and exact trade dispatch | Gives concurrent clients one accepted marketplace state. |
| Arbitrator role | Evidence review, rulings and its own escrow signatures | Allows a dispute outcome with one cooperating trader under the agreed script. |
| PostgreSQL | Durable market state, command receipts, scoped authority and encrypted recovery archives | Commits related market changes atomically and answers exact retries. |
| Ark provider / indexer | Ark protocol participation and output observations | Supplies protocol execution and evidence independent of a UI status label. |
| Nostr relays | Encrypted event delivery and retrieval | Connects participants without making a relay the market database. |
| Bitcoin services | Transaction, spend and chain observations; broadcasting where enabled | Supports actual Bitcoin receiving, withdrawal and recovery. Routine Ark trades do not wait for Bitcoin root scans. |
| Fiat payment method | Money transfer outside Arket | The buyer pays there and the seller checks receipt there. |

One Arket service runs both the coordinator and the arbitrator, with separate responsibilities in the
code. The Ark provider runs separately.

## 2. What happens when a user clicks

### An ordinary Ark send

1. The UI gathers destination and amount for review.
2. The worker checks current session and known reservations.
3. The SDK selects eligible funds and constructs the payment. Dispatch checks
   also cover the exact selected inputs.
4. SDK persistence and execution retain the attempt and returned operation ID.
5. Observation updates that operation's receipt. A display refresh can follow
   without holding the financial execution queue.

This does not acquire an Arket trade writer lease or wait for backup relay
readback. A failed observation cannot turn "unknown" into "not sent" and start
a second payment automatically.

Lightning, renewal and Bitcoin conversion have their own SDK lifecycles and
fee/deadline rules. They share exclusions, not a new account-wide trade lock.

For outgoing Lightning invoices, the Swap SDK uses Solver Discovery. Incoming invoices and reusable payment links go through Arkade Money. Bitcoin deposits and withdrawals use the Arkade SDK directly.

### A marketplace action

1. The UI displays the exact terms or requested action.
2. The worker validates them and signs a domain-specific command. Financial
   work retains the exact attempt before disclosure.
3. The Nostr channel encrypts and routes that request to the pinned service.
4. The coordinator authenticates it, checks current terms and revision, and
   commits the accepted transition and receipt through the existing SQL owner.
5. If it is a financial phase, scoped authority and the recovery record must
   match. The coordinator forwards the exact SDK payload to the provider.
6. The browser checks the authenticated result. Required Ark observations
   establish funding or payout; a market receipt alone cannot do so.
7. Encrypted change hints notify the other session. It consumes a complete
   result or reads the committed update and verifies the relevant terms.

Wallet-funded takes use this writer before the winning market transition. The
coordinator retains the payer's exact consent and return before dispatch, commits
one observed funding attempt, and can dispatch approved returns for losing
attempts while the payer is offline. A losing payer can resume from authenticated account recovery without
visibility into the winning trade. After an interrupted submission the unlocked
wallet retries the saved command in the background. It only reports a refund
after verifying the exact spend. A separate maker default claim can remain
pending after the taker's own contribution has returned.

Full matched-trade updates also reach the unlocked worker while the trade room
is closed. The worker resumes approved contributions, pairs the offer deposit
and sends the buyer's payout authorization through the usual trade execution
path. Wallet completion wakes every waiting trade.

For a new fixed-amount sale, the app selects [automatic funding](../web/src/help/guides/market/create-offer.md#can-my-wallet-fund-a-sale-automatically)
by default. The seller approves the limit when locking the deposit. The
unlocked wallet prepares a spendable sale output at publication or after a
top-up. Arket and the Ark operator can then fund the winning match while
the seller is offline. An earlier match, a spent output or a price above
the limit requires manual funding.

The market read owner checks listing, full-trade and recipient-check revisions
within the current account. The worker keeps its own retry progress for durable
recovery when a full trade is already displayed. Archive summaries locate
candidate operations. Once the worker has a full payout plan, it checks the
known operation directly against the same authenticated journal phases.
The saved trade room can open from its account's cached projection. Take
discovery scans saved commands independently. Resuming a contribution or
return goes through the worker's financial queue.

The seller’s approval and the provider’s finalization are separate records. A release can still be
pending after the seller approves it.

For all signatures and stages, see [the escrow walkthrough](../CONTRACTS.md#5-a-normal-trade-step-by-step).

Offer pause/resume uses that same signed command and SQL receipt owner. The unlocked
worker routes these availability commands before SDK connection and financial queue
gates. Pause changes metadata only, and resume checks the original deposit.
A definitive refusal retires the pending attempt, including a refused draft deletion. **Your offers**
shows drafts, open offers and paused offers. Open **In progress** for active trades or **Activity**
for completed trades. The isolated component lab shares
these list and receipt views with an in-memory dataset and no wallet or network owners.

## 3. Who acts during the trade

| Stage | Buyer | Seller | Coordinator/arbitrator | SDK/provider |
| --- | --- | --- | --- | --- |
| Offer and acceptance | Reviews terms and standing admission as maker or taker | Same responsibility for their role | Validates signed terms and atomically publishes/matches | Funds the maker deposit when publishing |
| Take approval and funding | As taker, funds the deposit. As maker, authorizes the wallet at publication to move the deposit into escrow once it verifies the match. | As taker, funds the deposit and the Bitcoin for sale together. As maker, combines the deposit and sale amount in one transaction after the match, with manual or preapproved funding. | Commits one funded take under the offer lock. As arbitrator, co-signs the move from the maker’s original deposit into the matched escrow. | The maker’s wallet signs and submits that move. The Ark provider co-signs. Either wallet can record the observed output. The funded trade has two outputs. |
| Ready for payment | Checks both outputs and signs the payout before paying. Includes a free renewal for ordinary readiness. | Supplies the first free renewal with an eligible joint take and can send instructions as soon as the match commits. | Verifies both outputs and signs the timing proof at an opted-in joint match or on buyer payout approval. | Supplies the observed escrow outputs |
| Escrow renewal | Either unlocked participant can approve the next free renewal | Can authorize the same renewal while the buyer is offline | Uses the signed approval once and verifies both replacements. A lost reply triggers [queue recovery](../server/internal/httpapi/renewal_recovery.go) | Batches both inputs. [Signer changes](../server/internal/market/rotation.go) require a new participant signature |
| Fiat payment | Pays externally and reports payment, authorizing the same payout after renewal | Checks external receipt | Records the buyer's statement without treating it as bank proof | No new Ark payout just because the buyer reported payment |
| Normal release | Saves returned payout recovery material in the background | Approves release and adds the required Bitcoin signature | Checks consent and receipts. After renewal, the arbitrator may co-sign the approved payout with the seller | Co-signs/finalizes the exact transaction |
| Completion | Observes their resulting funds | Observes their result | Records verified completion and applies standing outcome policy | Supplies payout observations |
| Dispute | May submit evidence and, if permitted, approve/sign the ruling | Same rights and responsibility | Freezes chat, reviews evidence and signs the exact award | Executes the eligible online award with the first accepted permitted peer |

A taker can request their own return after a maker no-show. The separate penalty requires a signed claim and waits for the original maker timeout. An expired, swept maker deposit can leave that penalty unpaid.

Your fee depends on who listed the offer. Your payout depends on whether you bought or sold Bitcoin.
The [amount example](../CONTRACTS.md#4-where-the-money-goes) shows both arrangements.

Standing is mandatory marketplace admission for both roles. A pending outcome
claim retries through its existing owner; it does not pause ordinary wallet
payments or unrelated durable backup publication.

## 4. Why there are several kinds of stored data

| Store | What belongs there | What it cannot prove alone |
| --- | --- | --- |
| Local encrypted vault and recovery store | Keys or key locators, exact authorizations, pending attempts, signed recovery material | Whether an external service executed a request after losing its reply |
| SDK repositories | Protocol intents, wallet history, swap and maintenance state | Fiat receipt or the coordinator's current trade policy |
| Coordinator PostgreSQL | Accepted trades, command receipts, revisions, authority and encrypted recovery archives | Bitcoin settlement without the corresponding verified observation |
| Nostr recovery replicas | Encrypted copies of required recovery material | That all history exists, that an input is unspent, or that a payment settled |
| UI projections | Balance display, progress, loaded trade and activity rows | Permission to sign or release a reservation |

The [Activity reader](../web/src/wallet/activity.ts) returns available payments while
exact trade observations run in the background. Failed metadata reads or display commits
retain their own backoff without stopping other trades in the same bulk pass. Encrypted
offer-template reads and writes are ordered by the account's [settings owner](../web/src/wallet/storage.ts),
so creating a draft and remounting its wizard cannot reorder an earlier save. Session
guards still run after asynchronous waits and before write admission.

A recovery record retains essentials that cannot safely be inferred after a
crash. Re-fetchable chat history and display caches do not belong in every
financial checkpoint. The recovery phrase derives keys; it cannot recreate
arbitrary transaction signatures, unknown trade terms or missing random swap
and signing-session material.

A restored balance can appear before reservation restoration completes.
Showing recovered data does not grant spending permission. The existing
admission owner must establish which inputs are already committed before
new selection can proceed.

## 5. What an outage means

| Failure | Expected behavior |
| --- | --- |
| A backup relay is unavailable | Background replication retries. Ordinary payments and new trades do not add a backup-acknowledgement wait. |
| One coordinator-channel relay fails | Another configured route can carry the same authenticated work. No route reaching the service means market requests cannot complete. |
| Coordinator is unavailable | New market transitions wait. Already loaded information and independently recoverable signed material can remain available. This does not automatically disable unrelated SDK wallet spending. |
| Ark provider or indexer is unavailable | Required protocol execution or observation waits. Nostr cannot manufacture an Ark result. |
| The connection drops after submission | The wallet keeps the original operation and checks its result with the service that handled it. The payment may have gone through even if the reply never arrived. |
| Recipient closes during payout | Executor uses the immutable accepted preparation; recipient later restores their original authorization and final phase without signing or submitting. Coordinator retention is required until that copy is saved. |
| An exact input is uncertain or already spent | Keep its exclusion or reject the conflicting path. Unrelated eligible funds remain separate. |
| Recovery history is incomplete | Report incompleteness in the relevant recovery/case view. An empty relay response is not proof that no saved work exists. |

The scoped writer prevents competing devices from executing conflicting trade
work. Its fence is an ownership version checked at dispatch. A lease expiring
does not cancel a transaction already disclosed to a provider.

## 6. Where to read the code

Browser source files in the table are under `web/src`.

| Question | Main source |
| --- | --- |
| How does the UI reach the worker? | [wallet/client.ts](../web/src/wallet/client.ts), [wallet/worker.ts](../web/src/wallet/worker.ts) |
| Where do explicit wallet commands run? | [Worker command admission](../web/src/wallet/command-admission.ts), [SDK connection](../web/src/wallet/ark.ts), [conversion and renewal](../web/src/wallet/sdk-maintenance.ts), [withdrawal](../web/src/wallet/withdrawal.ts) |
| What happens after a trade hint or observation? | [Marketplace reads](../web/src/trade/market-reads.ts) coalesce reads. The [private trade projection](../web/src/trade/owned-trades.ts) tracks detail coverage and notifies the worker. [Trade follow-up and retention](../web/src/wallet/trade-follow-up.ts) handles unfinished recovery and standing work, deferred sync, and matched-trade follow-up on the financial queue. |
| How are conflicting inputs excluded? | [Wallet input exclusions](../web/src/wallet/input-exclusions.ts), [wallet escrow reservations](../web/src/wallet/escrow-reservations.ts), [coordinator reservations for seller pairing and Bitcoin disputes](../server/internal/store/trade_inputs.go) |
| When can the wallet start a new take? | The [pending take module](../web/src/wallet/pending-takes.ts) checks saved Matches for the same offer and actor before review and funding. |
| Who proposes and advances a trade? | [Wallet trade runtime](../web/src/wallet/trade-runtime.ts), [Go command orchestration](../server/internal/httpapi/trade.go), [market transitions](../server/internal/market/transition.go) |
| Who constructs and verifies payouts? | [wallet/trade.ts](../web/src/wallet/trade.ts), [Go funded policy](../server/internal/market/funded.go) |
| Where are exact financial phases saved? | [wallet/financial.ts](../web/src/wallet/financial.ts), [wallet/recovery-store.ts](../web/src/wallet/recovery-store.ts) |
| Who forwards trade transactions? | [wallet/writer.ts](../web/src/wallet/writer.ts), [Go writer execution](../server/internal/httpapi/writer_execution.go) |
| Who commits the accepted trade? | The [SQL trade owner](../server/internal/store/trade.go) rechecks [market transition policy](../server/internal/market/transition.go) under the row lock and commits the receipt; [scoped writer authority](../server/internal/store/writer.go) remains separate. |
| What controls communication? | [service.ts](../web/src/service.ts), [Go typed service](../server/internal/httpapi/channel.go), [Go Nostr transport](../server/internal/httpapi/channel_transport.go) |

The Go handlers still live in `httpapi`. Current market calls reach them through the typed Nostr
service. The former HTTP routes and SSE channel are retired.
