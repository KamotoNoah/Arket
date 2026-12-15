# Who can move the Bitcoin in escrow?

Once the trade is secure, each escrow output requires two of three signatures. The buyer and seller normally sign the payout. Arket’s arbitrator can sign with the seller for an approved release after renewal, or with either trader in a dispute. The Ark provider also co-signs transfers on Ark.

## What am I signing?

Sofa Owl offers to sell 100,000 sats for $100 by bank transfer. Herb Rabbit wants to buy them. Before Rabbit accepts the offer, Arket asks for approval to lock a 5,000-sat deposit.

1. Follow the [VTXO inputs](ark.md) on the left of the review diagram to the **Outputs** on the right.
2. Tap **Sign** in the middle to see what your signature would approve. Opening this explanation won’t move any funds.
3. Tap **2 of 3** beside the deposit to see who can spend it later.

![The 2 of 3 popup lists buyer and seller, buyer and Arket, or seller and Arket.](../../../../public/assets/help/screens/escrow-spend-permission.webp "Under this multisignature contract, neither Owl nor Arket can spend Rabbit’s deposit alone.")

### Inspect: Why is my first deposit different when I post an offer?

When Owl posts the offer, there’s no buyer yet. The question mark beside **Locked deposit** explains the rules for this first deposit. Once Rabbit accepts, Owl’s wallet combines the full 5,000 sats with the 100,000 sats for sale. Arket and the Ark provider co-sign the transfer into escrow.

The original deposit has a timeout. After the last possible match time plus the funding window, Arket’s arbitrator and the provider can spend it together without Owl’s signature. They can return it in full if nobody matched or pay a claim if Owl [missed the funding deadline](../problems/trade-payment.md#how-do-i-recover-locked-funds).

## When does the Bitcoin move?

Before Rabbit [pays the $100](../start/first-trade.md#pay-the-seller), Rabbit’s wallet checks both deposits and the 100,000 sats for sale. It signs a payout that fixes how much each person will get and where the Bitcoin will go.

Rabbit sends the bank transfer and chooses **I’ve sent**. All 110,000 sats stay locked. Owl checks the bank account, sees that the full $100 has arrived and chooses **Release Bitcoin**. Confirming the release adds Owl’s signature.

![Of the 110,000 sats in escrow, Rabbit receives 104,000 sats, Owl gets 4,500 back and Arket receives 1,500 in trading fees.](../../../../public/assets/help/diagrams/escrow-receipt.svg "Rabbit gets the 100,000 sats purchased plus 4,000 back from the deposit. Owl keeps the $100 and gets 4,500 sats back.")

The [trading fees](../market/deposits-fees.md) come out of the deposits. [Follow each transaction in this sale](escrow-movements.md) to see what both wallets sign.

### Inspect: How does this differ from a Lightning hold invoice?

A Lightning hold invoice keeps a payment pending. Each channel along its route reserves funds and a slot for a hashed timelock contract (HTLC) until the payment settles, gets cancelled or times out.

If Rabbit used Lightning to fund the wallet, that payment finished before the trade began. The Bitcoin stays locked in a contract on Ark, so even a three-day bank transfer leaves the Lightning route free.

## What happens when escrow renews?

Renewal replaces both Ark outputs with new ones of the same value under the same rules. If that happens before the buyer reports payment, the buyer’s unlocked wallet prepares a fresh payout automatically.

When you confirm **I’ve sent**, you also approve the same amounts for the same recipients after renewal. Once the seller sees the full payment, they can release the Bitcoin with Arket’s arbitrator and the Ark provider while you’re offline.

Your payment deadline stays the same. If you already reported payment, **don’t pay again**.

![The payment window ends first. The renewal window opens 48 hours before the earliest Ark output expires.](../../../../public/assets/help/diagrams/escrow-clocks.svg "Renewal leaves the payment deadline unchanged. A payment you’ve already reported still counts.")

### Inspect: Who pays for renewal?

The buyer’s initial approval covers one free renewal while both traders are offline. After a renewal, either trader’s unlocked wallet can authorize the next eligible free renewal, even from Home.

If the provider requires a fee, choose **Review escrow renewal fee** or, in a dispute, **Review required escrow renewal** when offered. The fee comes from the approving trader’s wallet. The amounts in escrow stay intact.

### Inspect: Why is my renewal pending?

If the connection drops, Arket can check and retry an approved renewal while both wallets are offline. After a long outage, either trader may need to unlock their wallet to refresh that permission. If the batch may already be signed, Arket waits for Ark to confirm what happened. Leave the original trade in place.

If Ark changes its signing key, open the latest Arket version and unlock your wallet. One trader can authorize the move while Ark still accepts the old key. The recipients, amounts and payment deadline stay the same. Wait for the trade to say it’s ready before sending money.

## What does a dispute request authorize?

The contract can check signatures, but it can’t tell whether Rabbit’s $100 reached Owl’s bank. If the traders disagree, either can [open a dispute](../problems/cancel-dispute.md).

Tap **Request** in the review to see both permissions. You’re asking Arket to decide who gets the Bitcoin and allowing one free renewal of the current escrow.

![The buyer signs a dispute request and allows Arket to co-sign a free escrow renewal if needed.](../../../../public/assets/help/screens/dispute-signing-permission.webp "“Automatic co-sign” covers renewal. The Bitcoin stays locked while the arbitrator reviews the evidence.")

Rabbit and Owl each have **24 hours from the opening of the dispute** to submit a statement. Each can talk privately with the arbiter. Messages don’t replace a statement. Missing the deadline puts their settlement at risk.

The ruling names who can approve. Check both payouts and the platform dispute fee before choosing **Approve dispute payment**. One eligible trader can approve even if the other disagrees.
