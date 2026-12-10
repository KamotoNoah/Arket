# Why can’t I spend my whole balance?

Available balance on Home is what you can spend now. Bitcoin you’ve committed to a trade, or that’s still on its way into your wallet, can show up elsewhere before it becomes available.

## My balance looks wrong. Where are the rest of my sats?

- **Reserved.** A payment or trade still needs these funds. Look in **Activity → Wallet payments** for the payment or locked deposit. Open the trade under **Your trades** to see whose turn it is.
- **Incoming.** Bitcoin sent to an on-chain deposit address needs to confirm and convert into Ark. Keep the wallet open. If it asks you to **Review conversion**, check the amount after fees.
- **Below the spending minimum.** A small piece of your balance is below the provider’s minimum for an Ark payment. Your wallet can combine it with other eligible funds in a later batch.
- **Funds found so far.** The wallet is still looking for funds after a restore. If the check pauses, follow [Moving to a new device](../problems/restore.md).

![A wallet activity entry showing 105,000 sats locked for a trade, with an Open trade action.](../../../../public/assets/help/screens/activity-locked-funds.webp "Open the trade from Activity to see what needs to happen before these sats can move.")

## How does Ark work?

Ark lets wallets transfer bitcoin without recording every payment on the Bitcoin blockchain. Your wallet signs with your keys, and the Ark provider helps complete the transfer. If the provider goes offline, [saved recovery files can let you move eligible funds to Bitcoin on-chain](bitcoin-exit.md).

## Why do some sats need renewal?

Bitcoin held in Ark comes in pieces called virtual transaction outputs, or VTXOs. Each has an expiry. Renewal moves the funds into a fresh output for the same wallet. While the wallet is open and connected, it renews eligible funds without a fee. If a saved payment is holding up renewal, [check the payment](../problems/pending.md) first.

Under **Settings → Wallet settings**, **Allow offline renewal** lets Arkade renew eligible funds back to your wallet while it’s closed. The service doesn’t need your keys. It can charge up to 1,000 sats per offline renewal. Turning it off stops new registrations. Funds already registered keep their existing terms.

If a trade room asks you to sign, [read about renewing trade escrow](../how/escrow-renewal.md).
