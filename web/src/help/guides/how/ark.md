# How Arket uses Ark

Once a purchase appears in your available balance, you can spend it on Ark without waiting for another Bitcoin block. You hold the keys to your wallet. The Ark provider checks and co-signs each transfer on Ark.

## Can I pay someone who doesn’t use Ark?

Yes. After buying 100,000 sats from Sofa Owl, Herb Rabbit wants to pay a friend. Rabbit opens **Send** and scans the friend’s payment request. The wallet handles each kind of request differently.

- **Ark address.** Choose **Instant Ark** to pay another Ark wallet directly.
- **Bitcoin address.** Choose **Bitcoin on-chain**. The Ark provider can include your payment alongside others in a single Bitcoin transaction. Your friend can check the transaction and wait for confirmation.
- **Lightning invoice.** If Lightning is available, your wallet arranges a swap. The swap provider pays the invoice in exchange for your sats on Ark.

The [payment review](../wallet/receive.md) shows how much the recipient gets and what you’ll pay in fees.

## Why can one input be larger than my deposit?

Your wallet holds Bitcoin in **virtual transaction outputs**, or VTXOs. Each VTXO can only be spent in full.

Take Rabbit’s original deposit. Rabbit needs 5,000 sats to accept Owl’s offer, but the wallet has a single VTXO worth 30,000 sats. Where do the other 25,000 go?

![A 30,000-sat input splits into 5,000 sats for the trade deposit and 25,000 sats in change.](../../../../public/assets/help/diagrams/ark-change.svg "Only 5,000 sats go into escrow. Rabbit can spend the 25,000 sats in change. This example assumes no network fee.")

## What do I trust the provider to do?

On Ark you can spend a payment before it settles on the Bitcoin blockchain. Until the batch containing your funds confirms, you rely on the provider to avoid signing a conflicting payment.

During a trade, Arket checks the provider’s signature on the payout before sending the traders’ [checkpoint signatures](checkpoints.md#why-does-arket-use-two-steps).

### Inspect: What happens when a VTXO nears expiry?

Ark outputs have a time limit. [Wallet renewal](../wallet/renewal.md) moves your sats into new outputs so you can keep spending them on Ark.

## What if the provider goes offline?

If the provider stops processing transfers, your wallet can use its saved records to move eligible funds onto Bitcoin through a [unilateral exit](../wallet/bitcoin-exit.md). Allow for a waiting period and network fees on each transaction you need to broadcast.

An exit keeps [trade funds locked](behind-a-trade.md). Once a secured escrow output confirms on Bitcoin and its waiting period ends, two of the three keys are still needed. The Ark provider’s signature is no longer required.
