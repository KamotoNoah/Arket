# Receive test Bitcoin

Arket uses Ark to move Bitcoin off-chain. Your available balance on Home shows how many sats you can use for a trade deposit or a sale.

## From another Ark wallet

If another tester has a funded Arket wallet on the same network, they can send test sats straight to yours.

1. From **Home**, select **Receive**, then **Ark**.

   ![The receiving panel](../../../../public/assets/help/screens/onboarding-receive.webp)

2. Share the receiving address or its QR code with the sender. Both wallets must use the same test network. Your recovery phrase stays private.

   ![The Ark receiving address](../../../../public/assets/help/screens/receive-ready.webp)

3. After the sender pays, check **Home** for available sats or open **Activity → Wallet payments** to find the receipt.

   ![The activity history](../../../../public/assets/help/screens/390-activity.webp)

## From Bitcoin or Lightning

**Bitcoin** appears when on-chain receiving is available. Give the sender the Bitcoin receiving address shown on that tab. An incoming deposit can show as pending while it confirms and converts into Ark. If the conversion needs a fee, open its review to see how many sats will reach the wallet before approving.

![Bitcoin receiving](../../../../public/assets/help/screens/390-bitcoin-receiving.webp)

**Lightning** appears on supported setups. Enter the amount in sats and choose **Create Lightning invoice**. Give the invoice to the sender and keep the wallet open until the payment completes, before the refund deadline shown. If new invoices are unavailable, ask the sender to use a receiving method you both support.

## Why does my balance look smaller?

The available balance excludes funds locked in trades or reserved for unfinished payments. A reported incoming deposit can also be waiting for conversion. Open its details before asking the sender for another payment. See [Check a pending payment](../problems/pending.md).

![Pending](../../../../public/assets/help/screens/bitcoin-conversion-pending.webp)
