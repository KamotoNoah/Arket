# How Arket works

Sir Blue River Fox can open a stall with a name, a price and a deposit. His splendid title carries little weight with Bitcoin. What counts is whose wallet signed, what amount it signed for, and where the money can go.

## What makes this market different?

Arket puts an Ark wallet and a person-to-person market in the same app. You hold the wallet keys. Each trade has its own animal persona, so you can recognize your counterpart in the room without publishing a permanent trader name. Payment details you choose to share can still identify you. In this preview the Bitcoin is test Bitcoin and the currency payment is simulated.

## Who does what?

Your wallet checks the proposed transactions and signs the spending instructions you approve. The coordinator publishes offers, records the accepted terms and keeps both traders on the same trade step. The Ark provider helps move Bitcoin off-chain and co-signs online transactions. The platform also acts as arbitrator if the traders disagree. Each has a different job. For example, the coordinator can record that a buyer reported payment, but it cannot see a bank transfer arrive.

## What is the contract?

An offer sets human terms such as currency, payment method and time allowed. The Bitcoin side has spending rules encoded in a script, often called a contract. **Escrow** is the Bitcoin locked under those rules. The buyer and seller keep their own keys. Once the trade is fully funded, spending the paired escrow requires two signatures from the buyer, seller and arbitrator, plus the Ark provider for the online transaction. The arbitrator alone cannot take the pot.

## Why fund in stages?

A maker puts down a deposit to publish an offer, before knowing who will take it. After a match, the taker commits a deposit and the maker’s deposit moves into escrow for this specific pair. The seller supplies the Bitcoin for sale. The buyer also authorizes the agreed payout. Only then does the room open the payment step. While either wallet still has work to do, wait before paying. [Follow a first trade on screen](../start/first-trade.md).

## How does the Bitcoin get out?

In an ordinary sale, the buyer reports payment and the seller checks receipt before approving release. The buyer receives the purchased Bitcoin. Both traders get their deposits back less their fees. [See a 100,000-sat example](../market/deposits-fees.md).

Closing an unmatched offer returns its deposit. Once matched, a return depends on the stage and the contributions already locked. A timer can make a return available. It does not send the funds by itself. If payment is disputed, the arbitrator reviews statements and decides the allocation. A ruling still needs the required approval and transaction before anyone receives funds. [Read the cancellation and dispute guide](../problems/cancel-dispute.md).

## What if my device disappears?

Your recovery words recreate your wallet keys. Picking up an unfinished trade also takes its signed records. Arket saves encrypted copies so a restored wallet can check commitments before spending again. Keep the original backup service addresses with your recovery information. [Back up your wallet and trades](../wallet/backups.md).
