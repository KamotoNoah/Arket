# Should I post my own offer?

Post if you want to set the price, payment methods and deadlines. Keep your wallet available when someone accepts. Posting and accepting can have different fees.

## How do I set the price?

1. In **Market**, choose **Create offer** and pick **Buy Bitcoin** or **Sell Bitcoin**.
2. Enter the amount in your currency. Choose the payment methods you’ll accept. The other trader picks one.
3. Check **Premium**. At 0% the buyer pays the market price. A positive premium raises the price and a negative one lowers it.

![A Buy offer for $102.50 USD with a +2.5% premium and 24 hours left.](../../../../public/assets/help/screens/market-buy-offer.webp "At +2.5%, $102.50 buys the same Bitcoin as $100 at the market price. The 24 hours are for finding a match.")

The amount in sats follows the exchange rate until someone accepts. The premium is already in the price. Arket takes the [trading fee](deposits-fees.md) from your deposit.

With **Amount range**, you still get one trade. If you offer $50 to $100 and someone takes $60, the remaining $40 won’t stay listed. [Your deposit covers the $100 maximum](deposits-fees.md#why-can-the-deposits-differ).

## What if my payment method is missing?

Open **Payment methods**, type the name in search, then choose **Add custom method**. Review the name and select **Add method**. Open the list again and select a checked name to remove it.

The name is public. Use up to 40 characters on one line and keep account numbers, addresses and contact details in the private trade chat. Each custom name counts toward the offer’s method limit. Choose **Custom** in Market or Telegram filters to match any custom name.

## Can I pay with a gift card?

Search for **gift** in **Payment methods**. Choose the store and region where the card can be redeemed. The **Amazon Gift Card** filter finds offers for all Amazon regions.

Keep the code out of the public offer. Share it in private trade chat only when Arket says it’s time to pay.

## Can I pay with USDT, USDC or Monero?

Yes. Choose the currency you want to price the offer in, then select **USDT**, **USDC** or **Monero (XMR)** as a payment method. You’ll use a separate wallet for that payment. Arket holds no USDT, USDC or XMR and cannot check the transfer.

Use **Instructions for the taker** to specify the network, how to calculate the amount and how many confirmations count as payment. If you use a conversion rate, include its source and when to read it. Share the receiving address in the private trade chat.

## Can my wallet fund a sale automatically?

By default, you [fund the sale yourself](../start/first-trade.md#secure-the-trade) after a buyer accepts. To automate this step, turn on **Settings → Wallet settings → Fund sales automatically**. It applies to new fixed-amount sell offers from this wallet on this device. Existing offers keep their original terms.

Check the amount marked **Reserved for automatic funding** before you publish. Only the deposit goes into escrow at publication. The sale amount stays in your wallet, but you can’t spend it elsewhere while it’s reserved. Pausing keeps the reservation. Closing an unmatched offer frees the sats. Anyone who sees the transaction can link the two amounts.

On a match, your unlocked wallet checks the buyer’s deposit and the new price. If the sale needs more sats, would leave 1–329 sats in change, or can’t use the reserved funds, review funding in **Your trades**. Always check your bank before releasing Bitcoin.

## How much time should I allow?

Under **Change timing**, set how long your offer stays listed. The fastest payment method sets the funding choices.

**Time to secure the trade** starts as soon as someone accepts. Choose a window long enough to [open Arket and secure your funds](../start/first-trade.md#secure-the-trade). Missing it can cost you your deposit.

The **payment window** starts once the buyer’s wallet verifies escrow and Arket accepts the signed payout. Allow time for the money to arrive and the seller to confirm receipt. A transfer sent on Friday that takes two business days may arrive on Tuesday.

Chat usually closes when the payment window ends. If **Chat** shows a different duration, it starts at the same time. Exchange payment details before chat closes.

If your funds won’t last through the trade and any dispute, choose **Edit timing** or review the shorter window Arket suggests.

## How do I publish or pause?

Keep account details out of **Public instructions**. Share them in [trade chat](../how/nostr.md#where-should-i-share-payment-details) after a match.

Check your terms on the review screen. Choose **Change persona** to get a new name and portrait for this offer. **Review deposit** saves your draft and opens the deposit details when you have enough sats. To finish later, choose **Save draft**. Find the draft in **Your trades → Unpublished offers** until it expires.

Lock your deposit to publish. If you need more sats, [add them from the draft](../wallet/receive.md#fund-a-trade) and review the deposit when they arrive.

If you’ll be away, choose **Pause offer** under **Your trades → Your public offers**. The listing clock keeps running and your deposit stays locked. Resume before expiry or [close for a full return](../problems/cancel-dispute.md#can-i-get-my-deposit-back).

Once your offer expires, [check your deposit or list the offer again](../problems/trade-payment.md#my-offer-expired-without-a-match).

## No matching offers?

In Market, choose **All offers** to see both sides. Open **Filters** to check the currency, payment method and maximum premium. Close **Filters** and tap the × beside a selection to remove it. Choose **More offers** if available to check the next listings.
