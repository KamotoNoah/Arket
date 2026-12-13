# Receive Bitcoin

On Home, choose Receive. The person paying you can scan the QR code or use the payment request you copy. Leave the amount blank to let them choose how much to send.

On devices that support sharing, tap the QR code to share the payment details. You can also copy them using the button below the code.

## Which code should I share?

Start with **Unified**, the code that combines the ways your wallet can receive Bitcoin. If the sender’s wallet can’t read it, ask which method they use and open **Choose another QR format**.

![The receive format selector with Unified selected and tabs for Ark, Bitcoin and Lightning.](../../../../public/assets/help/screens/receive-methods.webp "Choose one format if the sender’s wallet can’t read the unified code.")

- **Ark** lets another Ark wallet send you sats without waiting for a Bitcoin blockchain confirmation.
- **Bitcoin** gives them a deposit address on the Bitcoin blockchain. Keep Arket open while the deposit confirms and converts into sats you can spend. If there’s a conversion fee, **Review conversion** shows how much will reach your wallet.
- **Lightning** gives them a reusable code (LNURL) so they can enter the amount. For a one-time invoice, choose **Set an amount**, enter the sats and select **Create Lightning invoice**. Check what the sender pays and what you receive after fees. Keep the wallet open so it can collect the payment before the refund deadline.

The choices depend on your wallet’s provider. If the sender needs a method you don’t see, agree on one you both have.

## Has the payment arrived?

Open **Activity → Wallet payments** and look for the incoming amount. If the sender has paid and you still can’t spend it, [check the payment status](../problems/pending.md) before asking them to send it again.
