# Who can move the Bitcoin in escrow?

The buyer, the seller and Arket’s arbitrator each hold a different key. Once the trade is funded, releasing the Bitcoin on Ark takes two of those three signatures plus the Ark provider’s signature. On an ordinary sale, the buyer and seller sign at different times.

![From listing to release, the maker posts a deposit, the taker and maker secure the trade, the buyer authorizes the payout and reports payment, and the seller releases the Bitcoin with the Ark provider.](../../../../public/assets/help/diagrams/escrow-lifecycle.svg)

## What locks when we match?

The **maker** locks a deposit when posting the offer. It has its own contract because there’s no trading partner yet. The **taker** locks their deposit when accepting. If the taker is selling, their wallet also locks the Bitcoin for sale.

The maker now moves their original deposit into the matched trade. The new contract includes both traders’ keys. The maker, arbitrator and Ark provider sign this move. [Follow the deposit through a 100,000-sat sale](escrow-movements.md).

- **If the maker is buying**, their unlocked wallet can sign the move when it sees the match.
- **If the maker is selling**, they open the room and approve the deposit move and the Bitcoin for sale. The buyer waits until the room is ready for payment.

If the maker misses the funding deadline, the taker can [claim a return](../problems/timers.md). The original deposit has a separate [timeout rule](coordinator.md).

## Why can the buyer go offline after paying?

Before payment opens, the buyer’s wallet checks all three contributions and signs one exact payout. Its signature fixes the recipients, amounts and funds being spent. The payment clock starts when Arket verifies that authorization.

The buyer then pays outside Arket and reports sending the money. The seller checks their own payment account, chooses **Release Bitcoin** and confirms. Their wallet adds its signature to the saved payout, and the provider co-signs. The buyer can be offline. The receipt appears once Arket sees the payout arrive.

![A seller lists 100,000 sats. With both deposits, 110,000 sats enter escrow. At release the buyer receives 104,000 sats, the seller receives 4,500 sats and the platform receives 1,500 sats.](../../../../public/assets/help/diagrams/escrow-receipt.svg "In this example the seller posted the offer. Each trader’s fee comes out of their deposit.")

## What happens if the sale doesn’t go ahead?

If you both agree to cancel, both wallets approve returning the locked contributions to their original owners. There’s no trading fee. An outside payment, such as a bank transfer, has to be resolved separately.

In a dispute, the arbitrator signs the ruling and an eligible trader approves the payout. The Ark provider co-signs the transfer. The arbitrator and one trader can therefore settle the trade even if the other trader disagrees. [See how the arbitrator weighs evidence and divides the funds](../problems/cancel-dispute.md).

## Can the contract be used on Bitcoin itself?

Each contribution is an Ark virtual transaction output (**VTXO**), backed by signed Bitcoin transactions. A [saved exit](../wallet/bitcoin-exit.md) can move escrow onto Bitcoin. The contract has a waiting period that starts when the output confirms there. Once it passes, the same pairs of keys can spend without the provider.

If your trade is still on Ark and the room mentions expiry, [see how renewal works](escrow-renewal.md).
