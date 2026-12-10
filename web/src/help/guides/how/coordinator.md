# What can the coordinator do with my approval?

The coordinator runs the market. It matches offers, records what each trader approved and also acts as arbitrator. Your signing keys stay in your wallet. The coordinator’s power over a particular deposit comes from the contract you locked it into.

## What does my signature cover?

Take **I’ve sent** as an example. Your wallet signs a message naming you as the buyer, identifying the trade and reporting that you sent the payment. The coordinator can record that report. The seller still needs to check their account and [sign the Bitcoin release](signing-permissions.md).

The buyer’s payout signature fixes the funds, amounts and destinations. The coordinator keeps that approval. After the seller confirms receipt, their wallet adds its signature and sends the payout to the Ark provider. Changing who gets paid would require new signatures.

## Can my first deposit move while I’m away?

Yes. The deposit you lock to list an offer has a timed spending rule. After the latest allowed match time plus the funding window you agreed to, the arbitrator and Ark provider together can spend that original deposit without another signature from you.

Arket uses this rule to return an expired, unmatched deposit or settle a valid claim if the maker failed to fund a match. The contract checks the clock and the signatures. You rely on the coordinator to check the claim and apply the [agreed penalty](../problems/timers.md).

## What am I trusting the coordinator to do?

You rely on it to record the winning match and keep trade records available. It can delay a trade or withhold those records.

Once the deposit moves into [matched escrow](behind-a-trade.md), the rules change. The arbitrator and either trader form a valid signing pair, even if the other trader disagrees. The Ark provider also signs an online payout. In a dispute you’re trusting the arbitrator to weigh the evidence fairly. A Bitcoin contract can check signatures, but it can’t check a bank account. [See how a dispute is settled](../problems/cancel-dispute.md).
