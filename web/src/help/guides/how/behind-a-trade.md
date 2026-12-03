# How Arket works

Escrow is how Arket locks the Bitcoin for a trade until the right people approve where it goes. The seller puts in the Bitcoin for sale, and both traders put in a deposit. Once the trade is fully funded, no one can move that Bitcoin alone.

## Follow the sats

1. **Publish · 5,000 sats locked.** The seller lists 100,000 sats for sale and locks a 5,000-sat deposit so the offer can go live.
2. **Take · another 5,000 sats locked.** A buyer accepts the offer and locks their own 5,000-sat deposit.
3. **Secure · 110,000 sats in paired escrow.** The seller moves their deposit into the trade and adds the 100,000 sats for sale. The two deposits and the sale amount are now under the same spending rules. Arket checks all three amounts and the buyer’s payout approval before the payment step opens.
4. **Release · 110,000 sats distributed.** After checking payment, the seller approves release. The buyer receives the 100,000 sats they bought plus 4,000 sats from their deposit. The seller gets 4,500 sats back. The remaining 1,500 sats cover the trading fees.

![Deposit review before the trade is funded](../../../../public/assets/help/screens/buyer-deposit-review.webp)

[See how deposits and fees are calculated](../market/deposits-fees.md).

## Who can move the Bitcoin?

In a normal trade, the buyer approves the exact payout ahead of time. The seller adds their approval after checking the payment. The Ark provider adds the signature needed to complete the transaction online.

| What happens | Who has to agree |
| --- | --- |
| The seller releases the Bitcoin | Buyer and seller |
| Both traders agree to cancel | Buyer and seller |
| There’s a dispute | The arbitrator sets the payout and signs with a trader allowed by the ruling |

The Ark provider also signs each of these online spends. The trader and arbitrator approvals come from their own keys.

![The completed release in the trade room](../../../../public/assets/help/screens/buyer-release-observed.webp)

## What if a trade stalls?

Before a match, the person who listed the offer can close it and reclaim their deposit. After a match, the funding deadline can open a return path if a trader has yet to finish funding. The trade room shows what can be returned based on which funds actually moved. Once the payment window starts, its expiry still allows payment reporting and release. If there’s a disagreement, follow the room’s resolution steps. Moving any funds still takes a signed transaction. [See cancellation and dispute options](../problems/cancel-dispute.md).

## What Bitcoin enforces

**The contract.** Taproot lets a Bitcoin output commit to several spending conditions. The deposit for an unmatched offer has its own rules and requires the maker and arbitrator. Once that deposit moves into the matched trade, all three contributions use the paired escrow rules.

**The six ways to sign.** The paired contract recognizes three pairs of keys. There’s an online and a delayed on-chain version for each pair.

| Pair | Spending through Ark | Spending on Bitcoin |
| --- | --- | --- |
| Buyer + seller | Pair signs with the Ark provider | Pair signs after the delay |
| Buyer + arbitrator | Pair signs with the Ark provider | Pair signs after the delay |
| Seller + arbitrator | Pair signs with the Ark provider | Pair signs after the delay |

Bitcoin enforces the on-chain delay through **CheckSequenceVerify** (CSV). It counts from confirmation of the output being spent. The payment deadline in the trade room uses a separate clock. Bringing escrow on-chain requires the relevant signed exit transactions, and the two-signature rule still applies. Arket’s ordinary dispute process settles through Ark.

**The exact funds.** While funds are in Ark, each contribution is a virtual transaction output, or **VTXO**. Before signing, the wallet checks which output is being spent by its transaction ID and position, together called its **outpoint**. It checks the amount and locking script against the trade records, and checks where the proposed payout sends the sats. A fresh funding attempt uses new escrow keys.

**Recovery.** Your recovery words recreate your keys. Resuming a trade can also take the signed approvals and transaction records saved in encrypted backups. [See what to back up](../wallet/backups.md).

[Follow your first trade on screen](../start/first-trade.md).
