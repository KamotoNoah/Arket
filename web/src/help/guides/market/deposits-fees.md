# How much are trade deposits and fees?

Check your deposit and trading fee before you approve. The match fixes the amounts. On a normal release each trader pays their fee from their deposit.

## How much do I need in Arket?

This example uses a 5% deposit, a 0.5% fee for posting and a 1% fee for accepting. Suppose Sofa Owl offers to sell 100,000 sats for $100. Herb Rabbit takes the offer at the same exchange rate.

**Rabbit needs 5,000 sats in Arket** for the deposit. The $100 payment goes directly to Owl by bank transfer.

**Owl locks 105,000 sats in total**. The first 5,000 sats lock when Owl publishes the offer. The other 100,000 lock after Rabbit accepts. A seller taking a buyer’s offer locks both amounts together.

Owl can publish with just the deposit. For [automatic funding](create-offer.md#can-my-wallet-fund-a-sale-automatically) with a 110,000-sat limit, Owl needs another 110,330 sats available before Rabbit accepts. At the price in this example, 10,330 sats return to Owl as change.

Your [trade receipt](../start/first-trade.md#find-your-receipt) shows how much came back from your deposit and how much went to fees.

## Why can the deposits differ?

Your deposit is based on **the maximum** when you [post an offer](create-offer.md#how-do-i-set-the-price). It stays fixed in sats even if the exchange rate changes. The person who takes the offer locks a deposit based on **the accepted amount**.

Say Owl offers a range of $50 to $100 at the same rate as above. Rabbit chooses $60, or 60,000 sats. Owl’s deposit stays at 5,000 sats. Rabbit locks 3,000. Both fees use the 60,000 sats actually traded, so Owl pays 300 sats and Rabbit pays 600.

## What if we don’t finish?

You get your full deposit back if you close an unmatched offer or both agree to cancel. [Cancelling alone](../problems/cancel-dispute.md#can-i-get-my-deposit-back) or [missing the funding deadline](../problems/trade-payment.md#how-do-i-recover-locked-funds) can cost you the deposit.

If a new [automatic buy offer](create-offer.md#can-i-pair-my-deposit-while-offline) or [fixed sale](create-offer.md#can-my-wallet-fund-a-sale-automatically) funds both sides in one transaction, the payment window opens immediately. There’s no automatic compensation if the other trader stays offline. To recover the funds, agree to cancel or [open a dispute](../problems/cancel-dispute.md) when available.

For a range offer, the maker’s penalty depends on the accepted amount and the minimum penalty. A [dispute ruling](../problems/cancel-dispute.md#who-approves-the-ruling) shows its own fee. There’s no separate trading fee.
