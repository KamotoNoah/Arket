# Back up and restore your wallet and trades

Save your backup service addresses alongside your recovery phrase. When you change devices, Arket uses the addresses to find your trade and payment records and the phrase to decrypt them.

## Save your backup details

Open **Settings → Backup & recovery**. Copy each address under **Advanced recovery service addresses**. If you change services, keep **Previous recovery locations** too.

To see your words, choose **View recovery phrase** and enter your wallet password. Keep the words offline and private. Anyone with them can spend your Bitcoin.

Open the cloud icon to see which services received [encrypted copies](../how/nostr.md). Arket retries while connected. You can also choose **Retry pending copies**.

## Move to a new device

Let pending copies finish on the old device if you can. Your new phone needs to know which sats you’ve already committed.

1. On the new device, choose **Restore wallet → Restore an Arket account**.
2. Enter your recovery phrase and choose a password for this device.
3. Check the backup addresses, balance, open trades and unfinished payments. Keep the old device intact until you’ve found them all. It may hold the only copy of a recent payment.

**Import an ordinary wallet** skips trade recovery. Use it only for a compatible wallet you’ve never used in Arket.

If another device controls a saved operation or unilateral exit, check **Settings → Advanced tools → Device access for saved operations**. Resolve any pending operation before switching devices.

## I lost my phone or forgot my password

With your recovery phrase you can restore on another device or in a fresh browser profile and set a new password.

Biometrics can unlock the old wallet, but revealing the words requires its password. Before choosing **Remove saved sign-in**, make sure you have your phrase. Your recovery records stay on the device, but you’ll need those words to sign in again.

## My balance or trades are missing

If **Funds found so far** stops updating, choose **Retry discovery** when available. For an on-chain deposit that never converted to Ark, [scan your Bitcoin deposit addresses](bitcoin-exit.md#do-i-need-an-exit).

The backup archive check can finish while Arket is still restoring trades. If you see **Account recovery needs attention**, open **Settings → Backup & recovery**. Compare the service addresses with your saved list. After any correction, choose **Check recovery backups**, then **Retry account recovery** when available.
