# Deposits, fees and escrow

To buy 100,000 sats from someone’s offer, you need 5,000 sats of your own for the deposit. If the seller releases the Bitcoin, you get the deposit back minus your trading fee.

## How much do I need?

The **maker** lists the offer and locks 5% of its maximum Bitcoin amount. That deposit stays fixed in sats. The **taker** accepts and locks 5% of the amount they take. The seller also provides the Bitcoin for sale.

![The buyer’s deposit while waiting for the seller](../../../../public/assets/help/screens/buyer-deposit-observed.webp)

When the seller releases the Bitcoin, the maker pays 0.5% and the taker pays 1% of the accepted Bitcoin amount. Each fee comes out of that trader’s deposit. The premium is already part of the Bitcoin price.

## A 100,000-sat trade

A seller lists a fixed currency amount worth 100,000 sats. In this example, the rate is the same when the buyer accepts.

| Amounts in sats | Seller (maker) | Buyer (taker) |
| --- | ---: | ---: |
| Deposit locked | 5,000 | 5,000 |
| Trading fee | 500 | 1,000 |
| Deposit returned | 4,500 | 4,000 |

The buyer receives 104,000 sats, including the returned deposit. The seller gets the agreed currency payment and 4,500 sats back. On a range offer the two deposits can differ.

## Who can move the locked Bitcoin?

On a normal release, buyer and seller sign the payout and the Ark provider co-signs. [Follow the signatures through a trade](../how/behind-a-trade.md).

[Cancellation and dispute outcomes](../problems/cancel-dispute.md) follow different rules. A ruling can allocate up to the entire locked amount to the arbitration fee. Check the dispute terms before locking your deposit.
