# Send, receive or withdraw Bitcoin

You trade with sats in your Ark wallet. Open Receive to see which methods your provider supports.

> Check that both wallets use the same network before sending. Use real bitcoin only on **Bitcoin mainnet**. If Arket shows **Mutinynet**, use test sats only.

## Fund a trade

For example, taking a seller’s offer for 100,000 sats with a [5% deposit](../market/deposits-fees.md) requires 5,000 available sats.

If you have 2,500 sats available, tap **Receive 2,500 sats** in the offer. The QR code includes the shortfall. A partial deposit reduces the suggested amount. Check any earlier invoice or shared code before paying again.

Keep the trade open. Once the funds are spendable, check the price and approve the exact amount to lock. Someone else can still take the offer. If it closes, the sats stay in your wallet.

You can also choose **Receive** on Home. Scan the **Unified** QR code with the wallet you’re sending from. If it can’t read the code, open **Choose another QR format**.

On devices that support sharing, tap the QR code to share the payment details. You can also copy them using the button below the code.

![The QR menu with Unified selected and separate options for Ark, Bitcoin and Lightning.](../../../../public/assets/help/screens/receive-methods.webp "The Unified code can include an Ark address, a Bitcoin address and a Lightning request.")

## Choose how to receive

From another **Ark** wallet on the same network, send directly to your Ark address.

For **Lightning**, Arkade Money issues an invoice and delivers the funds to your Ark wallet. Share the reusable payment link (LNURL) or choose **Set an amount → Create Lightning invoice** under Lightning.

Once Arket has prepared a reusable Lightning link on this device, it checks your registration in the background when you unlock your wallet. This helps the QR code open faster. Arkade Money can see when that check happens, even if you don’t open Receive.

A receiving fee can leave you short of the deposit. Check **You receive in Ark** when a quote is available. Wait for the Ark funds to appear in your available balance before trading.

For an **on-chain deposit**, choose **Bitcoin**. The regular and Unified codes use your wallet’s own Bitcoin address. Keep Arket open after confirmation. Only free conversions run automatically. Otherwise, **Review conversion** shows the fee and what you’ll receive.

To close Arket after sharing the code, open **Bitcoin → Receive while Arket is closed → Get offline address**. This separate address lets the Ark operator sign the conversion for you. You trust it to return the funds to your wallet and respect the limit of 1,000 sats per deposit. The resulting Ark funds use your usual renewal terms.

This option requires automatic conversion and wallet renewal. Pausing either stops new registrations. Previously shared offline addresses keep their terms. Reopening Receive starts with the regular code.

## Open a request to pay someone

Share a single address, invoice or QR image with Arket on your phone. If you use an iPhone, open Arket after sharing. On desktop, drop a QR image into the wallet or open a payment link with Arket.

Unlock the wallet and check **Send**. Verify the recipient, amount and fee before you approve. If you were already reviewing something else, finish or close it first. You can always paste the request into an empty recipient field.

## Withdraw to a Bitcoin address

You can move several purchases to cold storage in one withdrawal. [Ark pays your address directly](../how/ark.md) in a batch, so there’s no Lightning swap fee.

1. Open **Send** and paste or scan your Bitcoin address. If several methods appear, choose **Bitcoin on-chain**.
2. Enter the amount you want to arrive, at least 546 sats. Arket adds the network fee to your cost. With **Send all available Ark funds**, the fee comes out of that balance.
3. Choose **Review Bitcoin withdrawal** and check the address, amount and fee. If the fee changes, Arket asks you to review it again.
4. Choose **Send** with the amount shown. You can [check for confirmation](balance.md#did-my-wallet-payment-go-through) from Home.

## Send to an Ark or Lightning wallet

Paste an Ark address into **Send** for a direct transfer. **Instant Ark** requires at least 330 sats and shows a fee of 0 sats.

For a Lightning address or LNURL, choose **Check Lightning address**. If the recipient also accepts **Instant Ark**, you can send directly for 0 sats in fees. Check the Ark address and amount before you send.

Choose **Lightning** or paste an invoice to pay over Lightning. Check the invoice amount, quoted swap fee and **Total cost** before you pay. Your Ark funds cover the invoice and fee.

If you lose the connection after confirming, [check the original transfer](balance.md#did-my-wallet-payment-go-through) before sending again.
