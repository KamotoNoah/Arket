# Where does the Bitcoin go during a trade?

You list 100,000 sats. A buyer takes the whole offer at the listed rate. You each lock a 5,000-sat deposit. When you secure the sale, Arket moves your existing deposit into the matched trade.

![Total locked rises from 5,000 to 10,000 sats. Pairing replaces the seller’s deposit at the same value. Funding the sale brings the total to 110,000. It stays there until release.](../../../../public/assets/help/diagrams/escrow-movements.svg)

## What does each approval sign?

A signed message records a decision. A **PSBT** (partially signed Bitcoin transaction) lets wallets collect the signatures for a Bitcoin transaction. [See the signature popup](signing-permissions.md).

### Inspect: Publish · Lock your 5,000 sats

Saving the draft signs the offer terms. Publishing locks the deposit. Your wallet and the Ark provider sign a funding PSBT and one checkpoint per wallet input.

The listing contract gives the arbitrator and provider a [timed right to spend this deposit](coordinator.md) together.

### Inspect: Accept · Lock the buyer’s 5,000 sats

The buyer signs the match terms and funds their deposit the same way. Before sending it, their escrow key signs a **return to their own address**. The arbitrator and provider can complete that return if someone else wins the offer or the buyer makes a valid claim after you miss the funding deadline.

### Inspect: Secure · Move your deposit, then fund the sale

One confirmation covers **two spends**. You, the arbitrator and the provider sign the pairing transaction. It moves your existing 5,000 sats under the matched trade’s rules. Once your wallet sees that replacement, it funds the 100,000 sats in a separate wallet transaction.

### Inspect: Ready to pay · Authorize the payout and one free renewal

The buyer’s wallet checks all three locked outputs. It automatically signs one payout PSBT, three checkpoint PSBTs and a lookup proof. This fixes who gets paid and how much. The sats stay locked.

For [one free renewal](escrow-renewal.md), it signs a separate registration proof and three partial **forfeit PSBTs**. These let the coordinator and provider retire those outputs and renew all three with the same amounts and spending rules.

### Inspect: I’ve sent · Report the outside payment

The buyer signs a message telling you they’ve paid. This step creates no Bitcoin PSBT. Check your payment account before releasing the Bitcoin.

### Inspect: Release · Complete the buyer’s saved payout

Your wallet signs the release message, then your escrow key co-signs the buyer’s saved payout, checkpoints and lookup proof. Your wallet verifies the provider’s signatures before sending the completed checkpoints. The buyer can be offline.

## Inside the payout PSBTs

![Each deposit and the sale amount feeds its own checkpoint. One payout spends the three checkpoint outputs together, paying the buyer 104,000 sats, the seller 4,500 sats and the platform 1,500 sats.](../../../../public/assets/help/diagrams/escrow-checkpoints.svg)

Each checkpoint spends one original escrow output. The payout spends the first output of each checkpoint. Your 500-sat fee and the buyer’s 1,000-sat fee come out of the deposits.

Pairing and the buyer’s deposit return each use one Ark transaction, one checkpoint and one lookup proof. The proof (`get-pending-tx`) lets the wallet look up an interrupted transfer.
