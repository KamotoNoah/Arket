# Where does the Bitcoin go during a trade?

Sofa Owl is selling 100,000 sats to Herb Rabbit for $100. With a 5,000-sat deposit from each trader, that puts 110,000 sats in escrow. A single payout settles the sale and returns both deposits after fees.

Owl locks a deposit to publish the offer. Rabbit locks another to accept it. Owl’s deposit and the 100,000 sats for sale move into [two-of-three escrow](behind-a-trade.md) together, either when Rabbit accepts or separately as shown below.

![First Owl locks 5,000 sats, then Rabbit locks another 5,000. Owl moves the first deposit and adds 100,000 sats. All 110,000 sats stay locked until release.](../../../../public/assets/help/diagrams/escrow-movements.svg "Follow Owl’s first 5,000 sats. The deposit moves when Owl secures the trade, so Owl only pays it once.")

## What does each signature do?

A trader can sign a message to record a decision, such as telling the seller they’ve paid. Spending Bitcoin takes a separate signature. The wallets use the **partially signed Bitcoin transaction** (PSBT) format to collect signatures on the same transaction.

### Inspect: Publish · Owl locks 5,000 sats

When Owl saves the draft, the wallet signs the offer terms. Publishing the offer is the step that spends Bitcoin from Owl’s wallet.

To fund the deposit, Owl’s wallet and the Ark provider sign a funding transaction and one intermediate transaction for each input. Each intermediate transaction is called a **checkpoint**.

With [automatic funding](../market/create-offer.md#can-my-wallet-fund-a-sale-automatically), Owl’s wallet signs an approval for this deposit and a separate sale output. It can prepare that output when Owl publishes or after Owl tops up and unlocks the wallet. Two offers can share that output, but only one can spend it. If Owl spends it elsewhere, Owl must fund the sale manually.

### Inspect: Accept · Rabbit locks 5,000 sats

The offer stays visible and open to other takers during preparation. Before funding, Rabbit signs the terms and a transaction that can return all 5,000 sats to Rabbit’s own address.

If Owl prepared the sale when publishing, Rabbit’s transaction can fund both sides. Rabbit approves one free renewal and a return of both contributions if the transaction settles without a valid match. Once Arket verifies both outputs and confirms the match, the payment clock starts.

With separate funding, Rabbit approves an [automatic return](../problems/trade-payment.md#how-do-i-recover-locked-funds) if someone else wins, Owl cancels before payment is ready or Owl misses the funding deadline. The arbitrator and the Ark provider can complete the return while Rabbit is offline.

### Inspect: Secure · Owl locks the Bitcoin for sale

With automatic funding, the arbitrator and Ark provider use Owl’s advance approval to move the original 5,000-sat deposit and 100,000 sats into escrow. Any change returns to Owl’s wallet.

For manual funding, Owl chooses **Confirm and secure trade**. Owl, the arbitrator and the Ark provider sign to move the deposit. Either way, Owl’s side of the trade is a single 105,000-sat escrow output. Rabbit’s deposit stays in its own output.

If Rabbit posted the offer, Owl would lock 105,000 sats together when accepting. With [automatic pairing](../market/create-offer.md#can-i-pair-my-deposit-while-offline), Rabbit’s deposit could move into escrow while Rabbit is offline. On a new offer funded in one transaction, Owl approves one free renewal and the payment clock starts at match. If that transaction settles without a valid match, both traders get their contributions back through a signed return. Separate funding still requires Rabbit to unlock before the funding deadline.

### Inspect: Ready to pay · Authorize the payout

Rabbit’s wallet can sign one payout PSBT, two checkpoint PSBTs and a proof for looking up the transaction while Owl’s transfer finishes. It checks both escrow outputs before sending the approval. The payout fixes the amounts and destinations. Arket’s acceptance starts the payment clock unless joint funding already started it.

For [escrow renewal](../wallet/renewal.md#what-happens-when-escrow-renews), the wallet signs a registration proof and two partial **forfeit PSBTs**. These let Arket and the provider renew both outputs once for free. Separate, time-limited permissions let them check or cancel a stalled request without moving funds.

### Inspect: I’ve sent · Rabbit reports the payment

Rabbit sends $100 through the bank and chooses **I’ve sent**. The signed message asks Owl to check for the transfer and authorizes the same payout if escrow renews. All 110,000 sats stay locked.

### Inspect: Release · Owl completes the payout

Once the full $100 arrives, Owl chooses **Release Bitcoin** and confirms the amounts. Owl’s signed message identifies Rabbit’s saved payout, checkpoints and lookup proof. The wallet uses a separate escrow key to co-sign them.

After renewal, if Rabbit has no signed payout for the new outputs, Owl’s wallet proposes one. Arket verifies Rabbit’s payment report and each renewal. Owl, Arket’s arbitrator and the provider sign. The wallet and Arket check the same recipients, amounts and fees on both release paths.

## Why two checkpoints for one payout?

The [Ark outputs](ark.md) hold 105,000 sats from Owl and 5,000 from Rabbit. Each checkpoint spends one of those outputs. The payout then spends the first output of each checkpoint, settling the sale and returning both deposits after fees in one transaction.

![One payout spends both checkpoint outputs together. Rabbit receives 104,000 sats, Owl gets 4,500 back and Arket receives 1,500 sats.](../../../../public/assets/help/diagrams/escrow-checkpoints.svg "Owl posted the offer and pays 500 sats. Rabbit took it and pays 1,000 sats. Both fees come out of the deposits.")

[Compare the two ways to send checkpoint signatures](checkpoints.md) to see what the Ark provider can do before it signs the payout.

### Inspect: How can I tell the two deposits apart?

In the signing review, tap the copy icon beside an input to get its **outpoint**. It identifies the transaction that created the deposit and the position of the output in that transaction, counting from zero.

### Inspect: What happens if the connection drops?

The wallet saves the signed checkpoints and holds back the traders’ checkpoint signatures until it verifies the Ark provider’s reply. If the reply goes missing, a signed lookup proof (`get-pending-tx`) lets the wallet check the original transfer.

Owl’s transaction uses one checkpoint for the original deposit and one for each wallet input. Rabbit’s deposit return needs one checkpoint. Each transaction has its own lookup proof.
