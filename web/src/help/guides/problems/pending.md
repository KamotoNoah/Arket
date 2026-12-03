# Check a pending payment

If the connection dropped after you approved a payment, reopen the original payment. Sending again could pay the recipient twice.

## For a wallet payment

1. Open the same wallet. Look on **Home** or in **Activity → Wallet payments** for the payment you approved.

   ![A transfer awaiting confirmation](../../../../public/assets/help/screens/ordinary-send-pending-output-observation.webp)

2. Check its destination, amount and status. For an Ark transfer, choose **Check payment**. Lightning and on-chain payments show their own next steps.

   ![Transaction details](../../../../public/assets/help/screens/sender-transaction-details.webp)

3. Leave the funds reserved while the wallet checks the payment. A pending backup copy tells you only that the backup still needs to finish.

   ![Wallet activity after checking the transfer](../../../../public/assets/help/screens/ordinary-send-event-converged-empty.webp)

If a Bitcoin deposit is marked **incoming**, open its conversion details. It may be waiting for confirmation or for your review of a conversion fee. [Receiving test Bitcoin](../wallet/receive.md) explains how each method reaches your Ark balance.

## For a market trade

Reopen the room under **Trades**. **Waiting for maker approval** means the maker’s wallet still needs to finish securing the match. When the buyer confirms **I've sent** with the amount and currency shown, the room records their payment report. The trade receipt shows when the Bitcoin payout completes and how much each trader received.

![The room immediately after a match](../../../../public/assets/help/screens/buyer-matched.webp)

If the payment window has passed, open [Which timer am I looking at?](timers.md) before choosing what to do next.
