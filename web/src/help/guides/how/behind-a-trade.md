# How Arket works

In Arket, the Bitcoin for sale and both traders’ deposits stay locked in escrow until the trade contract’s signing conditions are met. On a normal sale, the buyer signs the payout before paying. The seller signs the same payout after checking that the payment arrived.

## Follow the sats

You’re Mrs Gold Salad Tortoise, buying 100,000 sats from Duke Gold Banana Bear. The diagram’s “VTXO inputs” are the three amounts locked for this trade. The outputs show how the release divides those sats between you, Bear and the platform.

![Escrow release. Bear’s 100,000 sats for sale and both 5,000-sat deposits are the inputs. Tortoise, Bear and the Ark provider sign. The outputs pay Tortoise 104,000 sats, Bear 4,500 sats and the platform 1,500 sats.](../../../../public/assets/help/diagrams/escrow-receipt.svg)

1. **Bear lists the offer.** Bear signs the terms and locks a 5,000-sat deposit. The coordinator runs the market and publishes the listing. Moving that deposit takes Bear’s signature and the coordinator’s signature as arbitrator. The Ark provider also signs the online spend.
2. **You take the offer.** Your wallet locks your 5,000-sat deposit. The room may show **Waiting for the seller to lock the Bitcoin**. Bear must move the original deposit into the matched trade and add the 100,000 sats for sale.

   ![Your 5,000-sat deposit while you wait for Bear](../../../../public/assets/help/screens/buyer-deposit-observed.webp)

3. **Your wallet signs the payout.** It checks all 110,000 locked sats, who will receive them and how much each recipient gets. Changing any payout amount or recipient would require a new signature. Wait for the room to open the payment step before paying. Bear can release the Bitcoin even if you sign off.
4. **Bear checks payment and releases.** Bear adds the seller’s signature and the Ark provider co-signs. Your receipt shows **Bitcoin received** (100,000 sats) and **Deposit returned after fee** (4,000 sats). That adds up to 104,000 sats. **Your fee** shows the 1,000 sats already deducted from your deposit. Bear gets 4,500 sats back after a 500-sat fee. [See how trading fees are calculated](../market/deposits-fees.md).

   ![Tortoise’s receipt after Bear releases the Bitcoin](../../../../public/assets/help/screens/buyer-release-observed.webp)

## How much power does the coordinator have?

The coordinator can delay a match, withhold trade records or rule on a dispute. Its key alone cannot move the escrow. Even with the Ark provider’s cooperation, it still needs a trader’s signature.

For an agreed cancellation, both traders approve the return. In a dispute, the arbitrator decides the split and signs with a trader allowed by the ruling. Bitcoin checks those signatures. The traders rely on the arbitrator to judge the payment evidence. Funds stay locked after a deadline until someone completes an authorized payout or return. [See what happens if a trade breaks down](../problems/cancel-dispute.md).

## Which signatures does Bitcoin require?

Once the trade is funded, the Taproot contract requires signatures from the buyer and seller, or from the arbitrator and either trader. To settle off-chain through Ark, the provider must also sign.

If the escrow is brought onto the Bitcoin blockchain using its saved exit transactions, the same pairs can spend after a delay without the provider. Bitcoin measures that delay from the confirmation of the output being spent. The trade room’s [payment timer](../problems/timers.md) measures how long the traders agreed to allow for payment.
