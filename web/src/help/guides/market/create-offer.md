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

## Can I pair my deposit while offline?

The app selects automatic pairing by default for eligible buy offers. When a seller accepts and funds the sale, Arket and the Ark operator can move that deposit into the trade’s 2-of-3 escrow. The approval covers one deposit, including for an amount range. The operator checks the escrow rules and you rely on Arket and the operator acting independently.

On a new offer, if both sides fund in one transaction, **the payment window starts when the seller accepts**, even while you’re away. The seller can send instructions right away. You’ll need the seller’s agreement to cancel. Open Arket in time to check the payout and pay.

Choose **Advanced → Manual pairing** to leave pairing to your unlocked wallet. With manual pairing, separate funding or older offer terms, unlock before the funding deadline to verify escrow and sign the payout. Missing that deadline can cost you your deposit.

If you miss the deadline, the seller gets their funds back and the [deposit penalty](deposits-fees.md) applies. After automatic pairing, Arket enforces the deadline using the seller’s advance approval. That penalty has no timelock.

## Can my wallet fund a sale automatically?

Automatic funding is on by default for a new fixed-amount sale. Check the limit when you review the deposit. Your approval applies to this offer alone.

For example, a 100,000-sat quote gives a 110,000-sat limit unless the market maximum is lower. Only the **5,000-sat deposit** locks when you publish. To prepare the sale, your wallet needs another **110,330 sats** available, including 330 sats for change. These funds stay spendable.

**Selling through several offers?** Each needs its own deposit. Your wallet uses separate funds when it can. If two offers share the same sats, the first match to reserve them can fund automatically. If both match, fund the other manually before its deadline. If it’s still listed, top up and unlock to prepare it again.

**Only have the deposit?** You can publish now. Top up the amount shown and unlock your wallet while the offer is still listed. If it’s already unlocked, leave it open. Your wallet prepares the sale in the background without another approval.

Once the funds are ready, Arket and the Ark operator can move the agreed amount into escrow when a buyer accepts, even while you’re offline. The operator checks the limit, deadline and destination. This relies on the two services acting independently. Together they could bypass those checks on the two offer outputs.

If your wallet prepared the sale when you published, both sides can fund together. **The payment window can start as soon as a buyer accepts**, even while you’re away. If you share the funds with another offer or top up later, the sale funds separately.

Open **Your trades** to [fund the sale manually](../start/first-trade.md#secure-the-trade) if a buyer accepts before the funds are ready, if the price exceeds your limit or if you spend the sale funds. Your wallet won’t automatically replace funds you spend. Missing the [funding deadline](../problems/trade-payment.md#how-do-i-recover-locked-funds) can cost you the deposit, including during an outage. You still check your bank and release the bitcoin yourself.

To fund a fixed sale yourself from the start, choose **Advanced → Manual funding**. Sales with an amount range always use manual funding.

## How much time should I allow?

Under **Change timing**, set how long your offer stays listed. The fastest payment method sets the funding choices.

**Time to secure the trade** starts as soon as someone accepts. Choose a window long enough to [open Arket and secure your funds](../start/first-trade.md#secure-the-trade). Missing it can cost you your deposit.

The **payment window** starts at match when both sides fund together, or when Arket accepts the buyer’s signed payout for other trades. Allow time for the money to arrive and the seller to confirm receipt. A transfer sent on Friday that takes two business days may arrive on Tuesday.

Chat opens when the trade matches. The seller’s messages reach the buyer once the payment window opens. Chat usually closes when that window ends. If **Chat** shows a different duration, Arket counts it from the start of the payment window.

If your funds won’t last through the trade and any dispute, choose **Edit timing** or review the shorter window Arket suggests.

## How do I publish or pause?

Keep account details out of **Public instructions**. Share them in [trade chat](../how/nostr.md#where-should-i-share-payment-details) after a match.

Check your terms on the review screen. Choose **Change persona** to get a new name and portrait for this offer. **Review deposit** saves your draft and opens the deposit details when you have enough sats. To finish later, choose **Save draft**. Find the draft in **Your trades → Unpublished offers** until it expires.

Lock your deposit to publish. If you need more sats, [add them from the draft](../wallet/receive.md#fund-a-trade) and review the deposit when they arrive.

If you’ll be away, choose **Pause offer** under **Your trades → Your public offers**. The listing clock keeps running and your deposit stays locked. Resume before expiry or [close for a full return](../problems/cancel-dispute.md#can-i-get-my-deposit-back).

Once your offer expires, [check your deposit or list the offer again](../problems/trade-payment.md#my-offer-expired-without-a-match).

## No matching offers?

In Market, choose **All offers** to see both sides. Open **Filters** to check the currency, payment method and maximum premium. Close **Filters** and tap the × beside a selection to remove it. Choose **More offers** if available to check the next listings.
