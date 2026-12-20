# Arket · Trade bitcoin. Keep your keys.

Arket is a **peer-to-peer bitcoin market** built into a **non-custodial [Ark wallet](web/src/help/guides/how/ark.md)**. Buy and sell in your local currency. You pay the seller directly while multisig escrow protects the bitcoin.

[Mobile and desktop apps](#take-arket-with-you) · [Your first trade](web/src/help/guides/start/first-trade.md) · [Deposits and fees](web/src/help/guides/market/deposits-fees.md)

## Who holds the bitcoin?

The bitcoin for sale and both deposits sit in [2-of-3 multisig escrow](web/src/help/guides/how/behind-a-trade.md) on Ark. The buyer, seller and arbitrator each have a key. **No coordinator can move the bitcoin alone.**

Normally, the buyer and seller sign together. Once the seller confirms payment and releases the bitcoin, both traders get their deposits back minus fees.

Some Lightning marketplaces settle hold invoices when a dispute opens, giving the coordinator custody of the bitcoin. On Arket, the funds stay in multisig escrow throughout the [dispute](web/src/help/guides/problems/cancel-dispute.md). The arbitrator can review the evidence and sign with either trader.

## How fast is a trade?

On-chain multisig trades can leave you waiting for Bitcoin confirmations. On Ark, both traders can lock their funds without waiting for the next block. Once the seller releases the bitcoin, it’s ready to spend almost instantly.

For international SWIFT transfers, Arket supports payment windows of up to seven days, depending on the route. During a long trade or dispute, Arket can [renew the escrow](web/src/help/guides/wallet/renewal.md#what-happens-when-escrow-renews). The full amount and both deposits stay locked under the same signing rules. The agreed payment deadline stays the same.

## What’s with the animals?

<p align="center">
  <img src="web/public/assets/help/market-persona.webp" width="520" alt="A fox in a bow tie admires a slightly different fox in the mirror.">
</p>

Arket doesn’t ask for an email address or phone number to create a wallet. You share payment details in [encrypted chat](web/src/help/guides/how/nostr.md), though a bank transfer can still reveal your real name.

For every trade, your wallet creates a [fresh name, illustrated portrait and signing key](web/src/help/guides/start/animal-names.md). Keep your [recovery phrase and backup details](web/src/help/guides/wallet/backups.md) safe and you won’t need to save a separate token for each trade.

## Self-custody made simple

The bitcoin you buy [goes straight to your Ark wallet](web/src/help/guides/start/trade-funds.md#buying-bitcoin-on-ark). You don’t need an invoice to collect it. You hold the keys and can [send and receive bitcoin](web/src/help/guides/wallet/receive.md) on-chain or over Lightning.

## Take Arket with you

The **mobile and desktop apps** are the best way to use Arket. [Tor is built in](web/src/help/guides/problems/connection.md#arket-is-waiting-for-tor) on Android, iOS, Linux, macOS and Windows. Turn it on to hide your IP address from the market.

On your phone, unlock with a fingerprint or face scan and share payment requests straight to Arket.

[Back up your wallet](web/src/help/guides/wallet/backups.md) · [Payment help](web/src/help/guides/problems/trade-payment.md) · [Open source](LICENSE) · [Credits](web/public/licenses/)
