# Who can move the Bitcoin in escrow?

On a normal trade, the buyer's wallet signs first and the seller's wallet releases the Bitcoin after the payment arrives. The Ark provider also signs the transfer. The two traders can take their turns at different times.

## Why can the buyer go offline after paying?

Before the payment step opens, the buyer's wallet checks the Bitcoin for sale and both deposits. It signs a payout that fixes how much each person gets and where those sats will go. Once the buyer has reported payment, the seller can finish that payout after checking their own account. If the escrow needs [renewal](escrow-renewal.md), the buyer may need to sign again.

For example, Bear lists 100,000 sats for sale and Tortoise buys them. Each locks a 5,000-sat deposit. The contract holds 110,000 sats. The agreed release sends 104,000 to Tortoise, returns 4,500 to Bear and pays 1,500 in [trading fees](../market/deposits-fees.md).

![How 110,000 sats in escrow are divided between the buyer, the seller and the platform.](../../../../public/assets/help/diagrams/escrow-receipt.svg)

## What can the platform decide?

Arket's coordinator publishes offers, records trade progress and acts as arbitrator. It can delay a match or withhold trade records. If the traders dispute a payment, the arbitrator weighs the evidence each trader shares and decides the split. A trader eligible under the ruling must also approve the payout. [Read about disputes and arbitration fees](../problems/cancel-dispute.md).

## Which signatures does the contract check?

Once all three contributions are in the trade escrow, its Bitcoin script allows the buyer and seller to sign together, or either trader to sign with the arbitrator. Settling off-chain on Ark also requires the provider's signature. Changing a signed payout's amounts or destinations requires fresh signatures.

If saved exit transactions bring the escrow onto the Bitcoin blockchain, the same pairs can spend after a delay without the provider. That delay starts when the output being spent confirms on Bitcoin. The [payment timer in your trade room](../problems/timers.md) tracks the time you agreed to allow for payment and confirmation.
