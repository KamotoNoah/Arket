# Send a wallet payment

Use Send to pay a Bitcoin address or a Lightning invoice from your wallet. To buy or sell through a market offer, open that trade in Trades and use the actions in its room.

1. On **Home**, choose **Send**. Paste the recipient’s address, payment request or Lightning invoice. Check that it belongs to the test network you are using.

   ![Entering a payment destination](../../../../public/assets/help/screens/send-empty.webp)

2. If the request offers multiple ways to pay, choose one. Enter the amount in sats when prompted. An invoice with an amount already specifies what you’ll pay.

   ![Choosing a payment method](../../../../public/assets/help/screens/send-explicit-choice.webp)

3. Review the destination, amount, fee and total. On-chain Bitcoin goes through a withdrawal from Ark. Lightning has its own payment review. Confirm once the details match what you intend.

   ![Checking the Ark payment total](../../../../public/assets/help/screens/send-ark-review.webp)

4. Check the saved result in **Activity → Wallet payments**. A submitted payment can still be waiting for confirmation.

   ![Receipt](../../../../public/assets/help/screens/sender-receipt.webp)

If the connection drops after approval, [check the original payment](../problems/pending.md) before doing anything else. Sending again could pay the recipient twice.
