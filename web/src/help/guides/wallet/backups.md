# Back up and restore your wallet and trades

Save your backup service addresses alongside your recovery phrase. When you change devices, Arket uses the addresses to find your trade and payment records and the phrase to decrypt them.

## Save your backup details

Open **Settings → Backup & recovery**. Copy each address under **Advanced recovery service addresses**. If you change services, keep **Previous recovery locations** too.

To see your words, choose **View recovery phrase** and enter your wallet password. Keep the words offline and private. Anyone with them can spend your Bitcoin.

Open the cloud icon to see which services received [encrypted copies](../how/nostr.md). Arket retries while connected. You can also choose **Retry pending copies**.

## Unlock with biometrics

On Android or iPhone, open **Settings → Wallet lock** to enable or remove biometric unlock. It works only on that device. On Android, choose **Set up device biometrics** first if prompted, then return to Arket to enable wallet unlock. If your device can’t protect the key or a prompt fails, use your wallet password. Keep the password safe. You need it to reveal your recovery phrase.

Locking your phone or restarting the mobile app requires another unlock. Switching to a bank app leaves the inactivity timer running.

## Move to a new device

Use the same network and market coordinator you used on the old device. Never enter a mainnet recovery phrase in a test build.

Let pending copies finish on the old device if you can. Your new phone needs to know which sats you’ve already committed.

1. On the new device, choose **Restore wallet → Restore an Arket account**.
2. Select the number of words and enter them in order. If Arket flags a word, check that position. If it reports a checksum error, check every word and its order. Choose **Continue** and set a password for this device.
3. Check the backup addresses, balance, open trades and unfinished payments. Keep the old device intact until you’ve found them all. It may hold the only copy of a recent payment.

**Import an ordinary wallet** skips trade recovery. Use it only for a compatible wallet you’ve never used in Arket.

Continue unfinished trades from **Trades**. To switch devices for a unilateral exit, check **Settings → Advanced tools → Device access for unilateral exits**.

## I lost my phone or forgot my password

With your recovery phrase you can restore on another device or in a fresh browser profile and set a new password.

Biometrics can unlock the old wallet, but revealing the words requires its password. Before choosing **Remove saved sign-in**, make sure you have your phrase. Your recovery records stay on the device, but you’ll need those words to sign in again.

## My balance or trades are missing

If **Funds found so far** stops updating, choose **Retry discovery** when available. For an on-chain deposit that never converted to Ark, [scan your Bitcoin deposit addresses](bitcoin-exit.md#do-i-need-an-exit).

The backup archive check can finish while Arket is still restoring trades. If you see **Account recovery needs attention**, open **Settings → Backup & recovery**. Compare the service addresses with your saved list. After any correction, choose **Check recovery backups**, then **Retry account recovery** when available.
