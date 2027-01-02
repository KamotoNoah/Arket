# Who can read my messages on Nostr?

When Sofa Owl sends Herb Rabbit bank details in the trade chat, only Owl and Rabbit can read the message unless one shares it. Arket knows the trade, sender and time.

With [read receipts](../problems/trade-payment.md#what-do-the-marks-beside-my-messages-mean) on, Arket and your partner can also tell which messages your wallet displayed. You can turn them off in **Settings → Wallet settings**.

Your wallet uses Nostr to send encrypted messages through servers called **relays**.

![A relay delivers encrypted messages. Arket reads an offer or match request, the other trader reads chat and a restored wallet reads its own backups.](../../../../public/assets/help/diagrams/nostr-messages.svg)

## Where should I share payment details?

Anyone browsing Market can read **Public instructions**. Owl can use that space to ask for a bank transfer in US dollars. Once the trade is secure, Owl sends Rabbit the account number in chat.

If either trader [opens a dispute](../problems/cancel-dispute.md), Arket freezes the trade chat. Each trader can send the complete conversation to the arbiter with their statement or choose **Share no chat**. You can’t pick individual messages. Your partner decides whether to share their copy.

Each trader also has a separate, private **Arbiter chat**. The platform arbiter can read your messages. The other trader can’t.

### Inspect: How does chat stay private?

Owl’s wallet encrypts the text using both traders’ chat keys, then wraps it in a separate encrypted request to Arket. The coordinator opens the outer request to deliver the message. The text inside stays encrypted until Rabbit’s wallet reads it.

The wallet uses NIP-44 for encryption and NIP-59 to wrap requests for delivery.

## What does a relay know?

The relay can see where a message is going, when it arrives and how large it is. It can also delay or drop a message.

Suppose two buyers try to take Owl’s offer. Both might get a receipt from a relay. That just means the relay accepted their requests. Arket’s coordinator records one match, and Rabbit’s wallet checks the coordinator’s signed reply to confirm who got the offer.

## Can anyone see my past trades?

Your partner can’t see your other trades. Find your receipts in **Activity → Trade history**.

Your wallet encrypts its backup copies before sending them to relays. A backup relay can tell which copies belong together, but can’t read them. On a new device, your [service addresses](../wallet/backups.md) tell the wallet where to look and your recovery phrase gives it the key to read the copies.
