# Arket · Trade bitcoin. Keep your keys.

Arket is a *peer-to-peer* bitcoin exchange built into a **non-custodial [Ark wallet](web/src/help/guides/how/ark.md)**. Throughout the trade a multisig escrow protects the bitcoin and each user always own a key.

[Mobile and desktop apps](#take-arket-with-you) · [Your first trade](web/src/help/guides/start/first-trade.md) · [Deposits and fees](web/src/help/guides/market/deposits-fees.md)

<!-- €100 trade video -->

## Who holds the bitcoin?

The bitcoin for sale and both users' deposit sit in a [2-of-3 multisig escrow](web/src/help/guides/how/behind-a-trade.md) on Ark. The buyer, seller and arbitrator each have a key. This means that the platform can not move the bitcoin alone.

This is fundamentally different from other lightning channels based P2P marketplaces where the coordinator have full custody of all the funds during trades through the HOLD invoice he issues. On Arket, the funds stay in multisig escrow throughout the trade and also throughout the [dispute](web/src/help/guides/problems/cancel-dispute.md).

In a normal trade scenario, the buyer and the seller both agree on the outcome and they sign together, without ever needing the platform signature, for the Bitcoin release.

<p align="center">
  <img src="docs/media/release.webp" width="520" alt="The seller reviews the buyer and seller signatures, payouts and fees for the $100 sale.">
</p>

In case of dispute, the platform's arbiter will review the evidence and sign the bitcoin release (or restitution) with either trader.

## The most flexible P2P platform

Arket solves pain points of both slow On-chain multisig based platforms and lightning channels hold invoice based platform alike (where the duration of HOLD invoice itself needs to be capped in terms of duration) .

On Ark, both traders can lock their funds without waiting for the next block. Once the seller releases the bitcoin, it’s ready to spend almost instantly.
As such instant payments, such as Revolut, Wise and Instant SEPA work perfectly well.

On the other hand, traders could also choose slower payment methods, such as international SWIFT transfers, or regular SEPA transfers. Arket supports payment windows of up to seven days, depending on the route. During a long trade or dispute, Arket will automatically [renew the escrow](web/src/help/guides/wallet/renewal.md#what-happens-when-escrow-renews). The full amount and both deposits stay locked under the same signing rules.

## What’s with the animals?

<p align="center">
  <img src="web/public/assets/help/market-persona.webp" width="520" alt="A fox in a bow tie admires a slightly different fox in the mirror.">
</p>

Arket doesn’t ask for an email address or phone number to create a wallet.

For every trade, your wallet creates automatically a [fresh name, illustrated portrait and signing key](web/src/help/guides/start/animal-names.md). You only need to keep your [recovery phrase](web/src/help/guides/wallet/backups.md) safe and you won’t need to save separate tokens or keep track of each pseudonymous identity. The app will handle everything for you!

## Self-custodial trade made simple

<p align="center">
  <img src="docs/media/home.webp" width="880" alt="Arket Home with 242,500 sats available, a $100 sale awaiting a payment check and a €50 purchase due.">
</p>

The bitcoin you receive and buy [goes always straight to your Ark wallet](web/src/help/guides/start/trade-funds.md#buying-bitcoin-on-ark).

The app is designed to be as simple as possible in every stage of the trade, you don’t need an external wallet to complete any stage: the app itself is an Arkade-os SDK wallet and everything is handled smoothly while you hold the keys and you decide what to sign. You can also [send and receive bitcoin](web/src/help/guides/wallet/receive.md) easily over on-chain or over Lightning as the layers are integrated in the wallet.

## Take Arket with you

The **mobile and desktop apps** are the best way to use Arket. [Tor is built in](web/src/help/guides/problems/connection.md#arket-is-waiting-for-tor) on Android, iOS, Linux, macOS and Windows. Turn it on to hide your IP address from the market.

[Back up your wallet](web/src/help/guides/wallet/backups.md) · [Payment help](web/src/help/guides/problems/trade-payment.md) · [Open source](LICENSE) · [Credits](web/public/licenses/)
