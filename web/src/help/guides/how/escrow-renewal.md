# Why does my trade need renewal?

A bank transfer or dispute can outlast the Ark funds that hold a trade open. Renewal replaces those funds with three fresh outputs. Both deposits and the Bitcoin for sale keep their original amounts and spending rules.

## Which clock am I looking at?

Your **payment deadline** comes from the offer. When it passes, chat becomes read-only. You can still report a payment you already sent or release the Bitcoin after checking your account.

The **escrow expiry** comes from the lifetime of the Ark funds. Before payment can start, Arket checks that all three outputs last through the agreed payment window, plus a reserve for disputes. The default reserve is 102 hours. Arket uses the earliest of the three expiry dates.

![The chat deadline comes first. The renewal window opens 48 hours before the earliest Ark output expires.](../../../../public/assets/help/diagrams/escrow-clocks.svg "Timing is illustrative. Your trade room shows the agreed payment deadline.")

## Do I need to keep Arket open?

The buyer signs permission for one free renewal when their wallet signs the original payout. Opening a dispute also includes a free renewal permission for the funds in that case. Within 48 hours of the earliest expiry, the coordinator can use a valid permission and the Ark provider can carry out that renewal, even with both traders offline.

Each permission covers specific outputs. For another renewal, reopen and unlock Arket so your wallet can verify the replacement outputs and authorize them. If **Trade updates** asks you to open an unresolved trade, check the room while there’s still time to act.

## The room shows a renewal fee

Choose **Review escrow renewal fee**, or **Review required escrow renewal** in a dispute. You’ll see the exact cost in sats and any change back to your wallet. A paid renewal needs your approval and uses a separate wallet input. All three trade amounts stay locked in full.

If the provider hasn’t confirmed the renewal, reopen the same trade to check its progress.

## Why does the buyer need to approve the payout again?

The old payout spends the old outputs. After renewal, the buyer can choose **Approve payout from renewed escrow** to sign for the replacements. The original price, payment deadline and any report that the buyer has already paid still stand. If the buyer is unavailable, the seller can [request a ruling](../problems/cancel-dispute.md).

In a dispute, the arbitrator needs at least 48 hours of verified escrow lifetime to issue a ruling. If renewal replaces the funds covered by an existing ruling, the award stays the same. The eligible trader reviews the payout against the new outputs before signing.
