# Can I cancel or open a dispute?

Only agree to cancel if neither of you owes the other money. Cancelling can’t reverse a bank transfer. If a payment is on its way, check it before deciding what to do.

## Can I get my deposit back?

| Where you are | What happens |
| --- | --- |
| Nobody took your offer | **Close offer** returns your full deposit. |
| You matched and payment isn’t ready | Once pending funding clears, **Cancel trade** shows the penalty. **Cancel and pay** confirms it. |
| You both agree to cancel | You each get your locked funds back in full. |

If the other trader [missed the funding deadline](trade-payment.md#how-do-i-recover-locked-funds), check for a refund before paying to cancel.

Cancelling alone can cost your entire deposit. With an equal split, a 5,000-sat penalty pays 2,500 sats to the other trader and 2,500 to Arket. The seller keeps the Bitcoin for sale.

If you took the offer and the maker cancels early, Arket can [return your funds automatically](trade-payment.md#how-do-i-recover-locked-funds). If your signature is needed, choose **Return my … sats**, then **Return my funds**.

## How do we cancel together?

Once payment is ready, open **More trade options** or, after the payment window ends, **Resolve this trade**.

1. Choose **Ask to cancel** and confirm. You can still chat until the chat deadline. You can choose **Withdraw my request**.
2. The other trader can choose **Agree to cancel and return funds** and confirm, or **Decline and continue trade**.

If you get a cancellation request after paying, [check your transfer](trade-payment.md#i-paid-wheres-my-bitcoin) before you respond.

## When can I open a dispute?

Once both traders have secured their funds, **Dispute available at** shows when you can ask Arket to decide. This follows the original funding deadline, even if the payment window is still open.

Choosing **Open dispute** freezes the trade chat. The Bitcoin stays locked. Tap **Request** in the review to [check what you’re signing](../how/behind-a-trade.md#what-does-a-dispute-request-authorize).

## How long do I have?

**Each trader has 24 hours from the moment the dispute opens to submit a statement.** Check **Statement deadline** in the trade for the exact time. If you miss it, the arbiter can decide without your statement and **you risk losing the settlement**.

If trade alerts are enabled, Arket can remind you in the last two hours if you still owe a statement. Check the deadline in the trade even if you haven’t received an alert.

The arbiter can rule as soon as both statements arrive or the 24-hour window ends. Manual review can take several days, depending on the case. Missing the deadline doesn’t automatically decide who gets the Bitcoin.

## Who can see my messages?

Open **Arbiter chat** to ask a question or answer a follow-up. Each trader has a private conversation with the arbiter. Keep messages concise and to the point. Once the arbiter issues a ruling, you can still read your conversation during approval and in trade history.

**Chat messages don’t count as your statement or extend the deadline.** Choose **Send my statement** and check for **Statement received**.

## What should I include?

You can send **one statement**. Give the agreed amount and currency, when you sent or received the money and what’s missing. Leave out passwords and recovery words.

Choose **Share the complete chat** or **Share no chat**. This choice covers only the frozen conversation between the two traders. Either trader can share it in full. Check your selection before choosing **Send my statement**.

## Who approves the ruling?

Check the buyer’s share, seller’s share and platform dispute fee. No separate trading fee applies. Arket’s arbitrator and one eligible trader [sign the payout](../how/behind-a-trade.md#what-does-a-dispute-request-authorize). The other trader’s agreement isn’t required.

If eligible, choose **Approve dispute payment** and review the amounts before **Confirm dispute payment**. If an exit is also available, the Ark option reads **Approve payment via Ark**.

## How do I review a unilateral exit?

Choose **Review unilateral exit** when available. If you’re eligible, **Choose unilateral exit and review fees** commits you to this method. You pay network fees separately.

If **Fund unilateral exit** appears, check **Total network fees** for the cost of unlocking escrow and paying the ruling. **Send at least** accounts for your balance and any fees already set aside.

Send the minimum in **one payment** to the Bitcoin address shown. Wait for confirmation before choosing **Check funding**. Further confirmations and waiting periods can delay the payout.

If the review stops, reopen the trade and choose **Resume fee review**. Check the amounts and fees before choosing **Approve and send to coordinator**. Keep Arket open until the coordinator confirms receipt.

## How long does the payout take?

After the coordinator confirms receipt, you can close Arket. Reopen the trade to see the current step.

1. **Move escrow on-chain.** Each step confirms a transaction and, when needed, a separate transaction that pays its fee. Earlier steps can take hours.
2. **Wait for escrow.** The required delay starts once both escrow outputs confirm. It’s about seven days on mainnet. Time spent waiting for earlier steps is extra.
3. **Pay the ruling.** The last step sends the approved amounts and waits for confirmation.

On the completed trade, open **How to access these funds** to see your Bitcoin address and receiving path. If your Taproot wallet doesn’t show the payment, extend its address scan through the receiving index shown there and check that the address matches.

If fees rise above the rate you approved, the coordinator waits for lower fees. If you see **Exit paused**, a transaction needed for this exit may no longer work. Keep your trade ID and the transaction link for review. Sending more money won’t fix a spent input.
