# Who can move the Bitcoin in escrow?

Once a trade is secure, two of three signatures can move the Bitcoin. The buyer and seller normally sign. Arket’s arbitrator can sign with either trader in a dispute or with the seller for a release the buyer already approved. The Ark provider also co-signs transfers on Ark.

Tap the lock between the portraits to see the amounts and signing rules.

## What am I signing?

Sofa Owl offers to sell 100,000 sats for $100 by bank transfer. Herb Rabbit wants to buy them. Before Rabbit accepts the offer, Arket asks for approval to lock a 5,000-sat deposit.

1. Follow the [VTXO inputs](ark.md) on the left of the review diagram to the **Outputs** on the right.
2. Tap **Sign** in the middle to see what your signature would approve. Opening this explanation won’t move any funds.
3. Tap **2 of 3** beside the deposit to see who can spend it later.

![The 2 of 3 popup lists buyer and seller, buyer and Arket, or seller and Arket.](../../../../public/assets/help/screens/escrow-spend-permission.webp "Under this multisignature contract, neither Owl nor Arket can spend Rabbit’s deposit alone.")

### Inspect: How can I check the locked funds?

Once both deposits are verified, tap the lock and open **Ark outputs** to see the transaction references, earliest expiry and any renewals.

### Inspect: Why is my first deposit different when I post an offer?

When Owl posts the offer, there’s no buyer yet. The question mark beside **Locked deposit** explains the rules for this first deposit. Once Rabbit accepts, the full 5,000 sats move into escrow together with the 100,000 sats for sale.

With [automatic funding](../market/create-offer.md#can-my-wallet-fund-a-sale-automatically), Owl approves a limit at publication. Once Owl’s wallet prepares the sale funds, Arket and the Ark provider can fund the sale while Owl is offline. For manual funding, Owl’s wallet signs the transfer with Arket and the provider after the match.

The original deposit has a timeout. After the last possible match time plus the funding window, Arket’s arbitrator and the provider can spend it together without Owl’s signature. They can return it in full if nobody matched or pay a claim if Owl [missed the funding deadline](../problems/trade-payment.md#how-do-i-recover-locked-funds).

## When does the Bitcoin move?

Before Rabbit [pays the $100](../start/first-trade.md#pay-the-seller), Rabbit’s wallet checks both deposits and the 100,000 sats for sale. It signs a payout that fixes how much each person will get and where the Bitcoin will go.

Rabbit sends the bank transfer and chooses **I’ve sent**. All 110,000 sats stay locked. Owl checks the bank account, sees that the full $100 has arrived and chooses **Release Bitcoin**. Confirming the release adds Owl’s signature.

![Of the 110,000 sats in escrow, Rabbit receives 104,000 sats, Owl gets 4,500 back and Arket receives 1,500 in trading fees.](../../../../public/assets/help/diagrams/escrow-receipt.svg "Rabbit gets the 100,000 sats purchased plus 4,000 back from the deposit. Owl keeps the $100 and gets 4,500 sats back.")

The [trading fees](../market/deposits-fees.md) come out of the deposits. [Follow each transaction in this sale](escrow-movements.md) to see what both wallets sign.

### Inspect: How does this differ from a Lightning hold invoice?

A Lightning hold invoice keeps a payment pending. Each channel along its route reserves funds and a slot for a hashed timelock contract (HTLC) until the payment settles, gets cancelled or times out.

If Rabbit used Lightning to fund the wallet, that payment finished before the trade began. The Bitcoin stays locked in a contract on Ark, so even a three-day bank transfer leaves the Lightning route free.

### Inspect: What does the buyer approve with “I’ve sent”?

Rabbit’s payment report also authorizes the same payout if [escrow renews](../wallet/renewal.md#what-happens-when-escrow-renews). After receiving the full payment, Owl can release the Bitcoin with Arket’s arbitrator and the Ark provider.

## What does a dispute request authorize?

Either trader can [open a dispute](../problems/cancel-dispute.md) to ask Arket to decide who gets the Bitcoin. The funds stay locked while the arbitrator reviews the evidence.

Rabbit and Owl each have **24 hours from the opening of the dispute** to submit a statement. Each can talk privately with the arbiter. Messages don’t replace a statement. Missing the deadline puts their settlement at risk.

The ruling names who can approve. Check both payouts and the platform dispute fee before choosing **Approve dispute payment**. One eligible trader can approve even if the other disagrees.

### Inspect: What permissions does Request show?

Tap **Request** in the review. Your signature asks for a ruling and allows one free escrow renewal if needed.

![The dispute request allows Arket to co-sign a free escrow renewal.](../../../../public/assets/help/screens/dispute-signing-permission.webp)
