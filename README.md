# Arket · A P2P Market on the Ark.

Buy and sell bitcoin peer to peer.

At its core, Arket is both a [self-custodial bitcoin wallet](web/src/help/guides/how/ark.md) built with the Arkade SDK and a [Nostr client](web/src/help/guides/how/nostr.md). The wallet handles funds and escrow on Ark. The Nostr client connects you to the market coordinator and your trading partner.

[Your first trade](web/src/help/guides/start/first-trade.md) · [Deposits and fees](web/src/help/guides/market/deposits-fees.md) · [Mobile and desktop apps](#take-arket-with-you)

https://github.com/user-attachments/assets/c2454c54-ea98-4469-9584-2437d669843f

## Who can move the bitcoin?

Once the trade is funded, the bitcoin for sale and both security deposits sit in [2-of-3 multisig escrow on Ark](web/src/help/guides/how/behind-a-trade.md). The buyer, seller and Arket’s arbitrator each hold one key.

**In a typical trade, the buyer and seller sign together.** The buyer’s wallet checks the escrow and signs the payout before the buyer sends fiat. The seller verifies that the money arrived, reviews the payouts and fees, then signs to release the bitcoin.

<p align="center">
  <img src="docs/media/release.webp" width="520" alt="The seller reviews the buyer and seller signatures, payouts and fees for the $100 sale.">
</p>

**In a [dispute](web/src/help/guides/problems/cancel-dispute.md), the same two-signature rule applies.** The funds stay locked while the arbitrator reviews the evidence. The arbitrator can then sign with either trader to carry out the ruling.

The Ark provider also co-signs transfers on Ark. [Follow the sats in a $100 trade](web/src/help/guides/how/escrow-movements.md).

## Set your price and payment window

Take an existing offer or [post your own](web/src/help/guides/market/create-offer.md). Set a premium or discount to the market price and choose which payment methods you accept. The rate locks in at the match. Both traders need sats for a deposit, and each sees their fee before signing.

- **Instant payments** · For a fast trade, choose SEPA Instant or Revolut. Funding escrow and spending the sats after release don’t require a new Bitcoin block.
- **Slower transfers** · Allow time for regular SEPA or SWIFT where available. Some routes support payment windows of **up to seven days**.

If you fund your wallet over Lightning, that payment settles before the trade starts. A three-day bank transfer leaves the Lightning route free. During a long trade or dispute, Arket can [renew escrow](web/src/help/guides/wallet/renewal.md#what-happens-when-escrow-renews) without changing the amounts or extending the payment deadline.

## What’s with the animals?

<p align="center">
  <img src="web/public/assets/help/market-persona.webp" width="520" alt="A fox in a bow tie admires a slightly different fox in the mirror.">
</p>

You might buy as Herb Rabbit today and sell as Heath Otter tomorrow. Your wallet creates a [fresh name, portrait and signing key](web/src/help/guides/start/animal-names.md) for every trade. Your trading partner can’t browse your history. You don’t need an email address, phone number or separate backup for each identity.

## What travels over Nostr?

When you post or take an offer, Arket sends a signed, encrypted request through Nostr relays. The market coordinator reads the request and signs the reply.

[Trade chat is end-to-end encrypted](web/src/help/guides/how/nostr.md). The coordinator delivers your messages but can’t read your payment details. Either trader can share the conversation with the arbitrator in a dispute.

Arket sees the sender and time of each message. It can link overlapping trades and identities used in the same session. A bank transfer may reveal your real name.

## From escrow straight to your wallet

<p align="center">
  <img src="docs/media/home.webp" width="880" alt="Arket Home with 242,500 sats available, a $100 sale awaiting a payment check and a €50 purchase due.">
</p>

The [bitcoin you buy](web/src/help/guides/start/trade-funds.md#buying-bitcoin-on-ark) lands in your Ark wallet. There’s no exchange balance to withdraw. Use the same wallet to [send and receive bitcoin](web/src/help/guides/wallet/receive.md) over Lightning or on-chain.

## Take Arket with you

Arket includes [Tor](web/src/help/guides/problems/connection.md#arket-is-waiting-for-tor) on Android, iOS, Linux, macOS and Windows. Turn it on to hide your IP address from the market.

[Back up your wallet](web/src/help/guides/wallet/backups.md) · [Payment help](web/src/help/guides/problems/trade-payment.md) · [Open source](LICENSE) · [Credits](web/public/licenses/)

## Where it runs

| | App | Relays |
| --- | --- | --- |
| Mutinynet (test bitcoin) | https://mutinynet.arket.trade | `wss://mutinynet.relay.arket.trade/` · `wss://relay.ditto.pub/` · `wss://relay.primal.net/` |
| Mainnet | https://arket.trade | `wss://relay.arket.trade/` · `wss://relay.ditto.pub/` · `wss://relay.primal.net/` |

Both of our relays also answer on their onion address over a plain WebSocket, so a Tor
client can reach them without a DNS lookup or a TLS certificate:

| | Onion relay route |
| --- | --- |
| Mutinynet | `ws://marketrpqna45egnffax6ff2qlwioe2ccqdmyjr6qvhv5ft2m2xzqayd.onion/relay` |
| Mainnet | `ws://arketrfnruo7a3gdq7inghawtjvfyy6vkrzpebgenw3nk7dwbsaacpad.onion/relay` |

Each app is an origin-pinned release: it runs only on the site it was built for, and it
checks the coordinator's identity before it opens a wallet. Wallet backups replicate to
every listed relay, each of which can be checked from the recovery screen.
