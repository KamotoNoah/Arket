# What does Nostr do in Arket?

Nostr carries messages between your wallet, the marketplace and your backup services. When you take an offer or send a chat message, Arket handles the connection for you. You don’t need to set up a Nostr account.

![Your wallet sends encrypted messages through Nostr relays. The coordinator reads market requests, the two traders read their chat, and your wallet reads its recovery copies.](../../../../public/assets/help/diagrams/nostr-messages.svg)

## Who sees an offer or a chat message?

When you take an offer, your wallet sends a signed request to the marketplace through a **relay**, a server that receives and passes on Nostr messages. Arket’s coordinator checks the request, records who got the match and sends back a signed reply. Public offer instructions are visible to anyone browsing the market.

Chat has another layer of encryption. For example, when a seller sends bank details, the coordinator can see which trade the message belongs to. Only the two traders have the keys to read the text. In a [dispute](../problems/cancel-dispute.md), either trader can share the complete saved chat with the arbitrator alongside their statement.

## Who can read a recovery copy?

Your wallet encrypts its saved trade and payment records before copying them to its backup relays. On a new device, your wallet uses your recovery phrase to recover the key that reads those records. Keep the original [backup service addresses](../wallet/backups.md) so it knows where to look.

## What can a relay tell about a payment?

A relay can see when a connection sends an encrypted message and the routing tags on its envelope. It can delay delivery or stop keeping a copy. The wallet uses NIP-44 encryption and NIP-59 gift wraps for marketplace requests and checks the reply against the coordinator’s public key.

A relay acknowledgement only means the relay accepted the message. If you’re waiting for Bitcoin, open the [original payment](../problems/pending.md) to see what the wallet has confirmed. If you’re waiting for a bank transfer, check the account where you expect it to arrive.
