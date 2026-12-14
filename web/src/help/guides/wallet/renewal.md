# How does wallet renewal work?

Each Ark output has an expiry date. Renewal moves the sats into a new output with a later expiry. Your wallet still controls them.

## I see a renewal in Activity

For a completed renewal, open **Activity → Wallet payments** and choose **View receipt**. The amount shown is how many sats moved into fresh [Ark outputs](../how/ark.md).

While your wallet is unlocked and connected, it can renew eligible funds automatically at zero cost. It can also refresh eligible funds during an approved trade if they expire too soon. If a payment is holding things up, [check that payment](balance.md#did-my-wallet-payment-go-through) first.

## Can funds renew while Arket is closed?

Yes, for eligible funds at addresses registered with the renewal service. Open **Settings → Wallet settings → Allow offline renewal**. Choose **Check offline renewal** if available.

The service can renew those sats only back to your wallet. It never gets your keys. Each offline renewal can cost up to **1,000 sats**.

Turning this off stops new registrations. Addresses already registered keep their existing terms. Open Arket regularly so it can renew any funds the service doesn’t cover.

## What about open trades?

Wallet renewal skips sats reserved for payments and trades. [Trade escrow renews separately](../how/behind-a-trade.md#what-happens-when-escrow-renews). You’ll see the exact cost before you approve an escrow renewal fee.
