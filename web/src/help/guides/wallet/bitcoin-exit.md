# What if the Ark provider goes offline?

A unilateral exit uses saved records to move eligible funds onto Bitcoin without reconnecting to the Ark provider. You’ll need access to Bitcoin services, network fees and time for confirmations and waiting periods.

## Do I need an exit?

For a brief outage, try [reconnecting your wallet](../problems/connection.md) first. Once the provider is back, you can [withdraw using Send](receive.md#withdraw-to-a-bitcoin-address) and skip the exit delay.

If a deposit never converted to Ark, choose **Settings → Advanced tools → Find Bitcoin deposits**. The scan needs the provider and pauses automatic conversion in this wallet. Existing offline addresses keep their terms. You can recover the original deposit only after Arket verifies that conversion was cancelled.

## How do I start?

1. Open **Settings → Advanced tools**. Choose **Open unilateral exit**, then **Review unilateral exit**.
2. Under **Return to your wallet**, select the funds and choose **Continue**. Check **Your Bitcoin destination** and how much you’ll receive.
3. Choose **Start unilateral exit** to review the network fees. You may need to send extra Bitcoin to the fee address shown. Check the fee balance before sending more.
4. When you’re ready, choose **Approve and continue**. Keep Arket open while it broadcasts the transactions. If interrupted, choose **Resume unilateral exit**.

For a failed Lightning payment, check **Lightning recovery** if available. A saved payment alone may lack the transactions needed for an exit. A Bitcoin refund has its own delay and can take longer than a refund on Ark.

## When can I spend the funds?

The waiting period starts when Bitcoin confirms the transaction that creates your output. For a standard wallet exit, that’s about **7 days on mainnet** or **35 minutes on Mutinynet**. The final payment also needs a confirmation.

Open **How to spend the recovered Bitcoin** to find the network and Taproot account for your Arket recovery phrase. Verify that the receiving address in your Bitcoin wallet matches **Your Bitcoin destination**.

Moving [trade escrow](../how/behind-a-trade.md) on-chain keeps it locked. The waiting period alone won’t release those funds. You still need an approved release, return or [dispute settlement](../problems/cancel-dispute.md#how-do-i-review-a-unilateral-exit) to collect your share.

### Inspect: Which address should I see?

A standard wallet exit uses the first receiving address of single-signature Taproot account 0 (BIP86). Arket shows the derivation path for your network.
