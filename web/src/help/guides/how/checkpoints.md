# What is an Ark checkpoint?

A checkpoint is a Bitcoin transaction that moves sats from escrow into a temporary output. The payout spends that output. Arket checks the Ark provider’s signature on the payout before sharing the traders’ checkpoint signatures.

## Where do the sats go?

Sofa Owl sells Herb Rabbit 100,000 sats for $100. Each puts down a 5,000-sat deposit. Owl’s deposit and the Bitcoin for sale share one [Ark output](ark.md#why-can-one-input-be-larger-than-my-deposit). Rabbit’s deposit sits in another.

Each output needs its own checkpoint transaction. One payout spends both checkpoint outputs together. These transactions normally stay off the Bitcoin blockchain.

![Owl’s 105,000 sats and Rabbit’s 5,000 sats pass through separate checkpoints. The payout sends 104,000 sats to Rabbit, 4,500 to Owl and 1,500 in fees to Arket.](../../../../public/assets/help/diagrams/escrow-checkpoints.svg "The same 110,000 sats pass through both stages. Neither trader pays another deposit.")

### Inspect: Why does Ark need checkpoints?

Suppose someone spends Bitcoin on Ark, then tries to spend the same sats again by taking an earlier output onto the Bitcoin blockchain. The provider can block that second spend by broadcasting one checkpoint. Without it, the provider might have to pay to publish a long chain of transactions.

## Who can spend a checkpoint?

In a normal release, Rabbit, Owl and the Ark provider sign the payout. Together their signatures let the payout spend both checkpoint outputs immediately. Arket’s arbitrator handles disputes and doesn’t need to sign this release.

If a checkpoint confirms on Bitcoin and its output stays unspent, **the Ark provider can claim it alone after a delay**. The provider can’t use this rule to take sats still in [secured escrow](behind-a-trade.md).

### Inspect: When does the delay start?

The wait starts when Bitcoin confirms the checkpoint. It lasts about seven days on mainnet. The payment deadline and [escrow renewal](behind-a-trade.md#what-happens-when-escrow-renews) don’t start or reset that clock.

The original escrow has its own waiting period on Bitcoin. Even after that delay, spending a secured escrow output takes two of the three keys held by the buyer, seller and arbitrator.

## Why does Arket use two steps?

Rabbit’s wallet signs the payout and both checkpoints before Rabbit sends the $100. Owl checks the bank account for the full amount and approves **Release Bitcoin**. Owl’s wallet adds the seller’s signatures and handles both steps automatically.

1. The wallet sends the payout with both traders’ signatures. It includes the two checkpoints **without their signatures**.
2. The provider signs all three transactions and sends them back. The wallet checks the signatures, adds the traders’ signatures to the checkpoints and saves the signed transactions. Then it sends the completed checkpoints to the provider.

By the time the provider can use the checkpoints, Owl’s wallet has a fully signed payout. Enforcing it on Bitcoin still requires the [saved transaction history](../wallet/backups.md) and network fees. The payout must confirm before the provider claims either output.

With **one-step submission**, the wallet sends all the signatures together. The provider can finish even if the wallet disconnects. The traders have to trust the provider to sign and return the payout because each transaction needs its own signature. A dishonest provider could sign and publish only the checkpoints, then claim the funds after the delay.

## What if the connection drops?

A missing reply leaves the outcome uncertain. If you see **Releasing Bitcoin**, reopen the [original trade](../problems/trade-payment.md#i-paid-wheres-my-bitcoin) and keep Arket connected and unlocked while it checks the saved transaction. **Don’t send the bank transfer again.**

You can spend the sats when they appear in your available balance. Until the payment settles in a Bitcoin batch, you still [rely on the provider](ark.md#what-do-i-trust-the-provider-to-do) to avoid signing a conflicting spend.
