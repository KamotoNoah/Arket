# Deposits, fees and escrow

Each trader locks a deposit in test sats. The seller also locks the Bitcoin being sold. A deposit secures the agreement and can be lost if the trade breaks down.

## How much do I need?

The **maker** locks 5% of the offer’s maximum Bitcoin amount at publication. That deposit stays fixed in sats. The **taker** locks 5% of the amount accepted. A buyer needs spendable sats for the deposit even on a first purchase.

![The deposit and funding total](../../../../public/assets/help/screens/buyer-deposit-review.webp)

On a normally completed trade, the maker pays 0.5% and the taker pays 1% of the **accepted Bitcoin amount**. Each fee comes out of that trader’s deposit. The premium is already part of the Bitcoin price.

## A 100,000-sat trade

A seller lists a fixed currency amount worth 100,000 sats. In this example, the rate is the same when the buyer accepts.

| Amounts in sats | Seller (maker) | Buyer (taker) |
| --- | ---: | ---: |
| Deposit locked | 5,000 | 5,000 |
| Trading fee | 500 | 1,000 |
| Deposit returned | 4,500 | 4,000 |

The seller supplies the 100,000 sats separately. On completion, the buyer receives those 100,000 sats plus 4,000 sats from their own deposit. The seller receives the agreed simulated currency payment and gets 4,500 sats back. A range offer taken below its maximum can have different-sized deposits.

## Who can move the locked Bitcoin?

Once the trade is fully secured, escrow requires two of three signatures from buyer, seller and arbitrator, with the Ark provider also signing online transactions. In an ordinary trade the buyer authorizes the payout and the seller releases it after checking receipt. The arbitrator cannot spend the funds alone.

[Cancellation and dispute outcomes](../problems/cancel-dispute.md) follow different rules. A ruling can allocate up to the entire locked amount to the arbitration fee. Review the exact terms before funding.
