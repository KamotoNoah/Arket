# Locked funds and pending payments

If your available balance looks wrong, check Activity → Wallet payments for a trade lock or unfinished payment. Reserved sats can’t fund another payment.

Tap the eye beside your balance to hide amounts on Home, including trade amounts and payment confirmations. Tap it again to show them. Opening a trade, payment or Activity still shows the amounts.

## A trade has locked my sats

Selling 100,000 sats? You might see 105,000 sats locked once you secure the trade. The extra 5,000 sats are [your deposit](../market/deposits-fees.md).

Choose **Open trade** to see what needs to happen next. **View movement receipt**, when available, shows how that trade affected your balance.

![A 105,000-sat entry marked Locked, with Open trade beneath the amount.](../../../../public/assets/help/screens/activity-locked-funds.webp "The trade ID helps you match the entry to the right sale.")

If you’re buying and you’ve paid the seller, [check the payment in your trade room](../problems/trade-payment.md#i-paid-wheres-my-bitcoin).

## Did my wallet payment go through?

A payment can reach the recipient even if you never saw the receipt. Open the saved transfer on Home before sending again.

For an **Ark payment**, choose **View payment → Check payment**. Arket checks the original transfer without resending it. Look for **Bitcoin sent**.

For an **on-chain withdrawal**, open **View withdrawal**. Once you have a transaction ID, choose **Check Bitcoin confirmation**. Submission can succeed before Bitcoin confirms. Your sats stay reserved while the outcome is unknown.

For a **Lightning payment**, open **View Lightning payment**. If paused, choose **Continue saved Lightning payment** when available. The refund time tells you when a failed payment becomes eligible for a refund. Check Activity for the actual return.

Keep the original device and its browser data. If the cloud icon shows a [pending backup](backups.md#save-your-backup-details), the payment itself may already be complete.

## I’m waiting for an incoming payment

On-chain deposits show as **Incoming** until they confirm and convert to Ark. For a regular address, keep the wallet open and choose **Review conversion** if prompted. If you paused conversion, open **Settings → Wallet settings → Resume automatic conversion**. For an [offline address](receive.md), the Ark operator handles conversion after confirmation.

For Lightning, check **Activity** for the incoming Ark funds even if the invoice says paid. Choose **Continue saved invoice** if offered and keep Arket open to collect before the refund deadline shown.

## What do the other balance labels mean?

**Wallet balance** can include funds still being checked. Use **Available balance** to see what you can spend. On a new sell offer, only your deposit locks when you publish. Even with [automatic funding](../market/create-offer.md#can-my-wallet-fund-a-sale-automatically), the rest stays spendable. Spending the sale funds means you’ll need to fund the trade manually if someone accepts.

**Funds found so far** means the wallet is still scanning. If it stalls, [check your recovery settings](backups.md#my-balance-or-trades-are-missing).

### Inspect: Why do some sats need attention?

If some **sats need renewal** or are **awaiting recovery**, keep Arket connected. Choose [Retry renewal](renewal.md) if offered.
