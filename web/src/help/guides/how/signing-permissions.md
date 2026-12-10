# What does my trade signature allow?

Before you confirm a trade action, tap **Sign** in the middle of the diagram to see who signs and what they approve. When you open a dispute, that control says **Request**. Opening the popup only shows the details.

## Who can spend my deposit?

Tap **2 of 3** beside an escrow output. An output is a specific amount of Bitcoin with rules about who can spend it. For the matched trade, any two of the buyer, seller and Arket can sign together. **Platform** means Arket’s coordinator. The Ark provider also co-signs an off-chain transfer.

![The open 2 of 3 popup lists buyer and seller, buyer and Arket, or seller and Arket.](../../../../public/assets/help/screens/escrow-spend-permission.webp "The control beside the deposit tells you who can spend it after you lock it.")

Your first deposit as the person posting an offer has a different contract. Open the question mark beside **Locked deposit** to inspect it, or [read about the coordinator’s timeout permission](coordinator.md).

## What can Arket do while I'm offline?

To open the payment step, the buyer's wallet checks the locked funds, signs the agreed payout and authorizes one free escrow renewal. The seller still checks their payment account and approves the release. Opening a dispute also gives Arket a renewal permission for the funds currently in escrow.

![The open Request popup shows the buyer signing the dispute request and Arket co-signing a free escrow renewal if needed.](../../../../public/assets/help/screens/dispute-signing-permission.webp "Automatic co-sign applies to the renewal. The Bitcoin stays locked while the dispute is open.")

Arket can use that signature with the Ark provider to replace the three escrow outputs as they approach expiry. Each replacement keeps its original amount and spending rules. The signature covers only those three inputs and a fee of zero. For another free renewal your wallet needs to sign for the new outputs. If a fee comes from your wallet, you review and approve it yourself. [What happens after renewal](escrow-renewal.md).

For the exact transactions behind each approval, [inspect the PSBTs for a worked sale](escrow-movements.md).

## Who approves a dispute payout?

Arket signs a ruling that specifies the amounts for the buyer, the seller and any arbitration fee. That fee can be as high as the full amount in escrow, including both deposits. The ruling names who may approve it. One eligible trader must review and approve that payout before it can move. Check the recipients and amounts under **Outputs**. [How dispute decisions work](../problems/cancel-dispute.md).
