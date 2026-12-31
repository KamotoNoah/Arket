# Arket glossary

Arket is a noncustodial Ark wallet and Bitcoin marketplace. Traders lock Bitcoin in escrow and
exchange fiat outside the app. [ARCHITECTURE.md](ARCHITECTURE.md) defines the financial and recovery
rules.

## Language

### People, identities and services

**Trader**:
A participant in a trade, without regard to role. Every trade has exactly two: the maker and the taker.

**Maker**:
The trader who creates an offer. Either the buyer or the seller.

**Taker**:
The trader who accepts an offer at one exact amount. Either the buyer or the seller.

**Buyer**:
The trader who sends fiat outside Arket and receives Bitcoin.

**Seller**:
The trader who supplies the Bitcoin and confirms receiving fiat.

**Persona**:
A trader's disposable per-trade signing identity. It signs market commands, carries one frozen appearance and belongs to an account.

**Actor**:
A persona's public identifier, as recorded on commands and receipts.

**Appearance**:
The visual identity of a persona (animal, title, colour word, name), chosen before joining, signed into the trade and then frozen. A recognition aid, never a key or proof.

**Account**:
The phrase-derived identity that groups one wallet's personas at the coordinator, and the scope of standing and encrypted settings. It is not proof of a unique person.

**Coordinator**:
Arket's marketplace authority: it validates signed commands, applies policy and holds the one accepted state of every offer and trade. It runs combined with the arbitrator.

**Arbitrator**:
The dispute authority inside the combined service. It reviews evidence, signs rulings and adds its own signature to authorized outcomes; it can never spend alone.

**Operator**:
The person who runs the combined service holding the arbiter key, working through the operator dashboard in an operator session.

**Service**:
The combined coordinator and arbitrator as a wallet reaches it: one pinned public key, addressed through configured relays.

**Ark provider**:
The separate Ark protocol service, with its indexer, that co-signs online transactions, runs batches and supplies protocol observations. It is never the coordinator.

**Solver**:
The service that quotes an outgoing Lightning payment and pays the invoice in exchange for Ark funds through a swap.

**Lightning receiver**:
The Arkade Money service that issues invoices for the wallet's reusable Lightning payment link (LNURL) and delivers the proceeds on Ark.

**Standing**:
A trader's mandatory marketplace reputation, held per account. Every publish and match must admit it; nobody opts out.

**Standing pass**:
A blind-signed credential proving a number of completed trades without revealing which. It is redeemed on admission and replaced according to the new trade's outcome.

**Standing window**:
The temporary coordinator record that shares one account's admitted standing across overlapping trades without an account-wide identifier or parallel passes. It can close once that trader has an outcome for every trade in the window.

**New**:
The explicit standing state of a first-time participant, admitted under the same rules as a pass.

**Claim**:
The accounting for a trader's standing once their participation ends. Their standing window determines whether a replacement pass is due.

### Offers, trades and money

**Marketplace**:
The part of Arket where traders exchange Bitcoin for fiat. The buyer pays the seller through the payment method in the offer.

**Wallet**:
The trader's personal Ark, Bitcoin and Lightning wallet, outside every trade. One wallet serves every flow; trades take spendable Ark from it.

**Ordinary payment**:
An Ark send from the Wallet that is neither a contribution nor a payout.

**Trade**:
The agreement between a maker and a taker, from its draft to a terminal state.

**Offer**:
A trade that nobody has matched yet: draft, listed, paused, or being withdrawn.

**Draft**:
An offer created and signed but not funded. It leaves view when its maker discards it or its lifetime ends (thirty minutes by default).

**Market policy**:
The signed version of marketplace terms a trade is bound to: ranges, bonds and windows. Later defaults never rewrite accepted values.

**Range**:
The inclusive minimum-to-maximum fiat amount a currency-priced offer accepts. The taker chooses one exact amount inside it.

**Rate**:
The signed Bitcoin–fiat price the coordinator observes and supplies, bound to currency, source and time. The taker accepts a fresh one; it is then fixed.

**Premium**:
The maker's signed price adjustment in basis points. Positive always means a higher Bitcoin price, whichever role the maker has. It is part of the price, not a fee.

**Bond**:
The collateral a trader locks to secure a trade, shown as a deposit. The maker bond uses the offer maximum at publication. The taker bond uses the accepted amount. Both default to five percent.

**Principal**:
The accepted amount of Bitcoin the seller supplies and the buyer receives.

**Contribution**:
One of the three locked parts of a funded trade: the maker bond, the taker bond or the principal.

**Escrow**:
The paired trade's two outputs and their shared [spending rules](ARCHITECTURE.md#wallet-funded-ark-escrow). One holds the buyer bond, the other the seller bond and principal. Each requires two of buyer, seller and arbitrator. The provider also signs on Ark.

**Lock**:
An output securing one or more contributions, identified by transaction, output index, value and script. To lock funds is to put them under the agreed spending rules.

**Generation**:
The version of a trade's escrow contract identity. Each new funding attempt uses a new generation and can never reuse an earlier contract.

**Take**:
A taker's signed attempt to accept an offer by contributing Ark funds. The offer stays open to competing takes until a match. At most one wins. An uncertain take stays pending until its original attempt is reconciled.

**Take return**:
The taker's pre-signed return of their full contribution if their funded take loses or can no longer match. A missed pairing after a match needs a separate signed claim.

**Match**:
The coordinator's atomic commitment of one take, which fixes the accepted terms. The time of the final eligibility check starts the funding window. Payment readiness starts the payment window.

**Pairing**:
The transfer of the full publication bond into trade escrow at or after a match. A seller-maker adds the principal in the same transaction. A seller-taker already supplied it when taking the offer.

**Automatic pairing**:
The buyer’s advance approval to move only their offer deposit into escrow when a seller accepts, even with the wallet closed. On new offers, a single transaction funding both sides can also open the payment window while the buyer is away.

**Automatic funding**:
A seller’s advance approval for Arket and the Ark operator to fund one fixed-amount sale up to a limit. Only the deposit locks at publication. Once the wallet prepares the sale funds, the seller can go offline. Spending those funds leaves the seller to fund manually.

**Sale reserve**:
An output set aside by an older sell offer to fund the principal.

**Funding window**:
The maker-chosen time, counted from matching, within which funding should be complete.

**Funding closure**:
The taker's signed claim to recover their full contribution if the maker misses the funding or approval deadline. The agreed penalty on the maker's deposit settles separately. A pending pairing must first be reconciled.

**Maker deposit timeout**:
The [absolute time lock](ARCHITECTURE.md#funding-deadline-and-returns) on the unpaired maker bond. After the last possible match time plus the funding window, the arbitrator and provider can spend that bond together. This can be later than the matched trade's funding deadline.

**Payment readiness**:
The point when verified escrow starts the payment and chat clocks and cancellation requires both traders. It starts at a jointly funded match under the new signed terms, otherwise at acceptance of the buyer’s payout authorization.

**Payment window**:
The agreed time for the buyer to send fiat and the seller to receive, check and confirm it. At least four hours, running only from payment readiness, and shown as "Payment and confirmation".

**Public timer**:
The public lifetime of a listed offer, after which it cannot be matched. Its end leaves the bond locked for withdrawal, offer renewal or a later timeout return.

**Trading fee**:
The marketplace fee taken from each bond on normal completion. The defaults are 0.5% of the principal for the maker and 1% for the taker.

**Arbitration fee**:
The amount a ruling allocates to the arbitrator from escrow. It replaces the trading fee in a dispute.

**Offer preset**:
A named personal template of editable offer preferences. It carries nothing signed, and applying it still needs review and consent.

### Authority: commands, consent and receipts

**Command**:
A persona-signed instruction for exactly one action on one trade at an expected revision. Its exact bytes are saved before disclosure and remain the authority for every retry.

**Consent**:
A trader's binding agreement to exact reviewed terms: amounts, fees, inputs, recipients. It is given through an explicit decision and carried by a signature.

**Review**:
The read-only presentation of the exact terms a consent decision is made on.

**Authorization**:
Signed consent kept for a later step, or for another party to execute, such as a payout authorization or a take return.

**Command receipt**:
The coordinator's stored result for one accepted command, returned again on an exact retry. It proves acceptance, never settlement.

**Command refusal**:
The coordinator's explicit rejection of a command or of one attempt to carry it out. A missing reply leaves the outcome uncertain.

**Revision**:
A trade's version. Every command names the revision it expects; the coordinator refuses a stale one under the trade-row lock.

**Writer**:
The trade-scoped authority that lets one device submit one saved operation to the Ark provider through the coordinator.

**Fence**:
The writer's ownership version, compared at dispatch.

**Lease**:
The writer's time limit. Its expiry never cancels work already disclosed.

**Local writer lock**:
The browser-level exclusivity that lets a single worker hold an unlocked wallet.

**Journal**:
The device's encrypted record of each financial operation's exact authenticated phases. Resumption and restore read it.

**Operation**:
One financial attempt with an identity of its own, made of ordered phases.

**Phase**:
One named step of an operation (preparation, submission, finalization, return, observation) whose exact payload is saved before disclosure.

**Submission**:
The exact transaction bytes built for a phase: the signed Ark transaction, its checkpoint transactions and the pending proof.

**Checkpoint transaction**:
A Bitcoin transaction the SDK builds for each input as the enforceable backstop of an Ark payment.

**Checkpoint**:
A saved application record needed to resume or recover an operation. It is not a checkpoint transaction.

**Strict checkpoint**:
A backup write whose acknowledgement must arrive before explicit Bitcoin execution may continue.

**Payout**:
The exact transaction that distributes escrowed funds to their recipients.

**Payout authorization**:
The buyer's signed authorization of the exact normal payout, saved before disclosure. The buyer’s wallet verifies the escrow outputs and supplies it before prompting the buyer to pay.

**Payment report**:
The buyer's signed statement that they sent fiat. It authorizes the same payout after verified escrow renewal. It moves no funds. The seller checks receipt separately.

**Escrow renewal**:
Replacement of both escrow outputs with new ones at the same amounts and under the same spending rules. A trader can authorize a renewal for the current outputs in advance. Each replacement needs fresh authorization for the next renewal.

**Release**:
The seller's approval of the exact payout after confirming fiat receipt.

**Return**:
A payout that sends contributions back to their owners.

**Payout preparation**:
The provider-built final payout transaction, verified and committed immutably before finalization, so that the executor can finalize and the recipient can recover in separate sessions.

**Review preparation**:
Warmed local work for the one offer under review. It allocates nothing lasting and grants no authority.

**Finalization**:
The step that completes an Ark transaction by releasing the participant checkpoint signatures withheld until the provider's response is verified.

**Complete**:
The coordinator's transition that records an independently observed outcome and ends a trade: completed, withdrawn, refunded or resolved.

### Evidence and uncertainty

**Observation**:
An independent read of the actual outputs through the Ark provider, or on Bitcoin. Only an observation establishes funding, payout or settlement.

**Settlement**:
The point at which a transaction's outputs actually exist for their recipients.

**Bitcoin confirmation**:
A transaction being included in the Bitcoin chain. It is distinct from broadcast, Ark settlement and market completion.

**Effect**:
Anything that can move money or release spending authority.

**Disclosure**:
The first release of signed material to an outside party, after which an effect may have happened. Everything required must be saved first.

**Attempt**:
One authenticated try at sending a command, with a fixed identity while valid. Re-sending it in a fresh envelope is the same attempt.

**Uncertain**:
Attempted without an authoritative outcome. An uncertain effect keeps its inputs excluded until exact evidence resolves it.

**Terminal**:
Finished for a trader (completed, withdrawn, refunded or resolved), with signed records and exclusions retained.

**Unsupported record**:
A saved signed record that no current path may execute. It and its exclusions are still preserved.

**Exclusion**:
An output withheld from new selection because a trade or unresolved operation already uses it.

**Reservation**:
One source of exclusions: the specific claim a trade or operation holds on exact inputs.

**Account recovery**:
Authenticating the coordinator's archive of an account's commands on a fresh device, and restoring its reservations before any conflicting spend.

**Reservation admission**:
The gate that lets a payment or trade proceed only once every known reservation for its inputs is installed. After a restore, it is the proof that the account's retained spending authority is fully known.

**Standing admission**:
The mandatory standing check before publishing or matching. It consumes a pass or declares New.

**Chat admission**:
The checks for reading or writing a trade conversation. Both traders can read at match. The buyer can write immediately. The seller can reply once the payment window opens. A cancellation request leaves chat permissions and the chat deadline unchanged.

**Hint**:
An encrypted wake-up from the service saying committed state may have changed. It is never the state and never evidence.

**Cursor**:
The device's saved read position among committed changes, used to catch up after a hint or a reconnect.

**Change**:
One committed event, shown only to the audience it was recorded for.

**Trade update**:
A trader’s view of a private change. A chat message, an arbitrator’s reply or an escrow follow-up advances the cursor without changing the trade’s revision.

**Trade guidance**:
The next step and available actions shown to a trader for the current trade, role and deadlines. Guidance grants no authority to act.

**Trade follow-up**

An unlocked wallet checks receipts, continues a match or release, or renews escrow as a trade progresses. The trader’s role and the current trade details determine which checks apply. A completed trade can still need a receipt check for a saved payout command. Each action still requires the original authority or a fresh approval.

**Listing**:
The public set of listed offers. Paused and draft offers never appear in it.

**Summary**:
A bounded row carrying a trade's state and routing metadata, enough for lists and history.

**Details**:
A complete trade with the recovery context needed before acting. A summary never satisfies a details read.

**Projection**:
A read-only view derived from observations and authenticated trade context. A projection is never a ledger or a permission to spend.

### Ways a trade ends

**Withdrawal**:
An unmatched offer's exact return of its whole maker bond, with no fee, shown as "Close offer". It excludes matching atomically.

**Bitcoin withdrawal**:
A cooperative Ark-to-Bitcoin move the trader reviews and approves in the Wallet. Not a withdrawal from an offer.

**Pause / Resume**:
Hiding an unmatched offer without moving funds, and re-checking the same bond before listing it again.

**Early cancellation**:
Before payment readiness, either trader may cancel once both deposits are confirmed and funding is clear. The agreed penalty applies to the cancelling trader's matched deposit. The platform and peer share the penalty. Any remaining deposit and principal return to their owners.

**Independent return**:
A trader's separate return of their own contributions after early cancellation. Observation of that return settles the trader's standing obligation for this trade even if the other trader's return is still pending.

**Cooperative cancellation**:
Both traders' consent to exact returns of the observed locks, with no penalty. A request may be declined by the peer or retracted by the requester.

**Dispute**:
The case either trader can open once the funding deadline arrives and escrow is paired. The signed request freezes chat and authorizes one free escrow renewal. A ruling determines the allocation.

**Frozen chat**:
The complete ordered signed conversation at the moment a dispute opens; new chat then closes.

**Statement**:
A participant's single encrypted evidence submission, disclosing either the whole frozen chat or none of it.

**Ruling**:
The arbitrator's signed decision binding generation, evidence, allocation and permitted traders. It spends nothing by itself.

**Allocation**:
A ruling's split of each contribution (principal, buyer bond, seller bond) between buyer, seller and arbitrator. Each row totals 10,000 basis points.

**Award**:
The exact outputs a ruling pays.

**Permitted trader**:
The role or roles a ruling allows to approve: buyer, seller or either.

**Executor**:
The one trader whose accepted approval commits first and who then signs the payout. Permission and selection are different facts.

**Dispute package**:
The signed Bitcoin payout, fee transaction and escrow proofs the selected trader’s wallet saves before handing the payout to the coordinator.

**Chat**:
The encrypted conversation between a trade's two personas, carried as signed commands and stored by the coordinator as ciphertext only.

**Chat delivery**:
Confirmation that the coordinator accepted a particular signed chat message. The wallet can save the message before delivery. Delivery says nothing about when the other trader reads it.

**Fiat instructions**:
The seller's payment details shared in encrypted chat. The buyer should wait for payment readiness before sending fiat.

### Wallet, session and worker

**Phrase**:
The recovery phrase. It derives every key but cannot recreate signed history, signing nonces or secrets.

**Vault**:
The password-encrypted store of the phrase on one device. Unlocking it opens a wallet session.

**Device**:
One browser profile's coordination identity, derived from the phrase, which scopes encrypted records and writer ownership. Device-local means existing only there.

**Worker**:
The single background context that holds the unlocked wallet, signs, routes commands and owns background work for one wallet session.

**Client**:
The page-side counterpart that sends commands to the worker and merges its wake-ups.

**Wallet session**:
The lifetime of one unlocked worker. Everything transient belongs to it and is discarded when it ends.

**Saved session**:
The capsule and ticket that let a reopened tab or app continue the unlocked wallet without the password until its idle deadline, explicit lock or logout. Capsule and ticket are stored on the device, never sent.

**Idle deadline**:
The last trusted activity plus the chosen lock time. Once it passes, the saved session is deleted rather than shown as locked.

**Writer handover**:
A new tab's request that an idle unlocked tab release the local writer lock. A tab with an in-flight effect refuses until the command finishes.

**Observer session**:
The coordinator-side session bound to a channel key by a signed challenge, through which a wallet makes private reads.

**Persona grant**:
An observer session's permission to read one trade as one of its personas. It is never spending authority.

**Challenge**:
The one-use proof that binds an observer session to a channel key.

**Financial queue**:
The worker's serialized lane for money-affecting effects. Observations, history and availability commands stay outside it.

### Transport over Nostr

**Channel**:
The one encrypted connection owner between a wallet's worker, or an operator tab, and the service.

**Pool**:
The wallet session's shared set of relay connections, which the channel and recovery borrow.

**Route**:
One relay destination saved with an attempt. Retries keep the original route.

**Relay**:
A Nostr event transport and store. It carries messages and decides nothing.

**Relay acknowledgement**:
A relay's confirmation that it stored an event. It is delivery progress only.

**EOSE**:
A relay's end of stored events for a query. It is neither completeness nor readiness.

### Recovery and backup

**Recovery record**:
A self-encrypted saved unit of essential, non-derivable material for an operation: exact consent, phases and checkpoints.

**Recovery store**:
The device's encrypted local store of recovery records.

**Replica**:
One complete verified copy of a specific recovery record on one backup relay. It proves neither completeness nor acceptance.

**Outbox**:
The durable queue that publishes and retries recovery records and deliveries in the background.

**Archive**:
The coordinator's client-encrypted store of a command's essential recovery, kept until the recipient has saved its own copy.

**Archive audit**:
An explicit check that recovery records are retained where expected. It is optional and never a spending gate.

**Recovery location**:
A saved relay route where replicas are written, changed only by verified replacement.

**Exit**:
The signed Bitcoin transaction graph that can bring an output on-chain. An escrow exit preserves the spending rules, so the trader still needs the required co-signature to spend it.

**Exit collection**:
The background gathering and authenticating of exit graphs for escrow outputs.

**Exit package**:
A saved, authenticated bundle of exit material for particular outputs.

**Lightning refund**:
The sender's recovery path for an unpaid outgoing swap. A Bitcoin refund needs the swap terms, signed transaction ancestry, the sender's key and the contract's relative delay.

### Ark and Bitcoin protocol words

**VTXO**:
An Ark virtual transaction output, backed by a transaction graph and spendable off-chain.

**Outpoint**:
A specific transaction output, identified by transaction ID and output index.

**PSBT**:
A Partially Signed Bitcoin Transaction: transaction bytes plus signing metadata. A matching transaction ID alone does not validate one.

**CSV**:
A Bitcoin relative timelock, read from chain history and never from the wall clock.

### Installed apps

**Connection choice**:
The installed app's Direct or Tor route, chosen on first launch and again after logout, when the previous choice is cleared. It belongs to the installation, never to a wallet.
