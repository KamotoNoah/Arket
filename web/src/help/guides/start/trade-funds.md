# Where do my trade funds go?

Arket is a peer-to-peer Bitcoin market with a built-in Ark wallet. You hold the keys. You can top up over Lightning where available and send the Bitcoin you buy to cold storage.

## Buying Bitcoin on Ark

You can buy 100,000 sats even if your Lightning wallet can only receive 40,000. The payout goes straight to your [Ark wallet](../how/ark.md). You don’t need a Lightning invoice to collect it.

In this example, you trade as Herb Rabbit. On Monday you find an offer from Sofa Owl, who’s selling 100,000 sats for $100 by bank transfer.

You [fund the deposit over Lightning](../wallet/receive.md#fund-a-trade). Once you have 5,000 sats available for the [5% deposit](../market/deposits-fees.md), you can take the offer. Before funding your own wallet, [check which network you’re using](first-trade.md#get-your-wallet-ready).

## How does trade escrow work?

Once the trade is secure, your wallet, Owl’s wallet and Arket’s arbitrator each hold one key. Any two can sign to move the Bitcoin. This is called **2-of-3 multisig**. The Ark provider also co-signs transfers on Ark.

1. Your wallet checks that both deposits and Owl’s 100,000 sats are locked. It signs a payout for the agreed amounts and destinations.
2. When **I’ve sent** becomes available, you transfer $100 to Owl’s bank account and mark the payment as sent.
3. Owl checks that the full $100 arrived and signs the release. You receive 104,000 sats, including 4,000 back from your deposit after the trading fee. You can spend them when they appear in your available balance.

If you disagree about the payment, the arbitrator can sign with either trader after reviewing the evidence. You can [check who signs at each step](../how/behind-a-trade.md) before approving a transaction.

## Instant payments and bank transfers

Monday’s payment arrived in minutes. On Friday you’d like to buy another 100,000 sats, this time from Milk Heron. Your bank says the wire won’t arrive until next week.

Check the [payment window](../market/create-offer.md#how-much-time-should-i-allow) before taking Heron’s offer. It needs to cover the weekend and give Heron time to confirm receipt. Some payment methods allow up to seven days.

You can use part of Monday’s payout for Friday’s deposit. The Bitcoin stays locked on Ark while the wire clears. When the wire arrives, Heron checks the amount and releases the Bitcoin.

## Trade personas and privacy

Owl knows you as Herb Rabbit. Heron sees Heath Otter. Each trade gets a new name, portrait and signing key. Neither seller can look up your other trades. [Try a new persona](animal-names.md) to see what changes.

Once both trades are complete, open **Activity → Trade history**. The first portrait in each row is yours.

![Two completed purchases in Trade history. You appear as Heath Otter in the latest trade and Herb Rabbit in the earlier one.](../../../../public/assets/help/screens/trade-history.webp)

Arket can [link overlapping trades](animal-names.md#can-arket-connect-my-trades) and personas used in one session. A bank transfer may reveal your name to the seller.

## Withdrawing to cold storage

You’ve now bought 200,000 sats in two trades. You can [withdraw both purchases together](../wallet/receive.md#withdraw-to-a-bitcoin-address). Choose **Send**, scan a receiving address from your hardware wallet and check the amount and network fee.

Ark can pay a Bitcoin address directly in a batch. Follow the withdrawal in **Activity → Wallet payments**.

[Walk through your first trade](first-trade.md) with Rabbit and Owl.
