# Before your first trade

Both traders need Bitcoin in Arket for a deposit. In this example, Herb Rabbit buys 100,000 sats from Sofa Owl for $100 by bank transfer.

## Get your wallet ready

> **Bitcoin mainnet** uses real money. If Arket shows **Mutinynet**, use only test sats and simulate the bank transfer. If you’re unsure which network you’re using, verify the app or site before funding your wallet.

Each trader locks a [5% deposit](../market/deposits-fees.md) of 5,000 sats. Owl also needs the 100,000 sats for sale.

1. Choose **Create wallet**, save your recovery phrase and set a password. If you’ve used Arket before, unlock your wallet or [restore it](../wallet/backups.md#move-to-a-new-device).
2. Open **Receive** on Home. You can [fund your wallet](../wallet/receive.md) from another Ark wallet, over Lightning or with an on-chain deposit.
3. Check your available balance. If you’re short, you can also [add the missing sats from the offer](../wallet/receive.md#fund-a-trade). Allow for any fees.

## Find or post an offer

Owl chooses **Sell Bitcoin** on Home. As the **maker**, Owl locks 5,000 sats to publish the offer.

For this fixed sale, [automatic funding](../market/create-offer.md#can-my-wallet-fund-a-sale-automatically) is on by default. If Owl starts with just the deposit, Owl can top up 110,330 sats and unlock the wallet before Rabbit accepts. The wallet prepares the sale automatically. Owl can also choose **Advanced → Manual funding**.

Rabbit chooses **Buy Bitcoin** and finds Owl’s offer in Market. By accepting, Rabbit becomes the **taker**. You can [post your own offer](../market/create-offer.md) whether you’re buying or selling.

Check the price, currency, payment method and instructions. Allow time for the seller to confirm receipt. A 24-hour window may be too short for a wire sent on Friday.

## Secure the trade

Rabbit chooses **Lock 5,000 sats and accept offer**. In the review, you can tap **Sign** to [inspect the transaction](../how/behind-a-trade.md). If the maker included instructions, read them and tick the box if you agree.

![A buyer reviews a 5,000-sat deposit and a 24-hour payment window.](../../../../public/assets/help/screens/buyer-lock-review.webp "You can change your name and portrait together before you accept.")

The offer stays open to everyone during review. Rabbit confirms with **Lock 5,000 sats to escrow**. If someone else wins the match, Rabbit’s [signed return](../how/escrow-movements.md#what-does-each-signature-do) covers the full deposit.

Once the trade matches, Owl checks that the Bitcoin reaches escrow before the [funding deadline](../problems/trade-payment.md#how-do-i-recover-locked-funds). With automatic funding, Arket and the Ark operator can move the deposit and sale amount into escrow even while Owl is offline.

Owl funds manually if Rabbit accepts before the funds are ready, Owl spends them first or the price exceeds the approved limit. The same steps apply if Owl chose manual funding.

1. Owl opens **Your trades → In progress** and selects the trade with Rabbit.
2. Owl checks the accepted amount. At the same price, Owl chooses **Lock 100,000 sats**, then **Confirm and secure trade**. Arket moves Owl’s original deposit into escrow with the Bitcoin for sale.

Missing the deadline can cost Owl the deposit.

**What if the buyer posted the offer?** The seller locks the deposit and the Bitcoin for sale together when accepting. With [automatic pairing](../market/create-offer.md#can-i-pair-my-deposit-while-offline), the buyer’s deposit can move into escrow while they’re offline. On new offers funded in one transaction, the payment window opens at match. If funding is separate, the buyer needs to unlock Arket before the funding deadline.

## Pay the seller

Wait for Arket to finish checking escrow and approving the payout before paying. Chat can open earlier. Use **I’ve sent** only after sending money.

Rabbit keeps the wallet unlocked so it can prepare the payout and check both deposits and the Bitcoin for sale. If Rabbit and Owl fund together, the 24-hour payment window starts at match. With separate funding it starts when Arket verifies the payout.

**Selling?** You can write in chat as soon as you match. Your messages stay [pending](../problems/trade-payment.md#what-do-the-marks-beside-my-messages-mean) until the payment window opens.

If you fund manually or take a buyer’s offer, you can also choose **Send payment instructions when escrow is ready** during the review. Arket sends that private note while your wallet is unlocked or when you next unlock it on this device, while payment and chat are still open.

**Remember on this device** saves the text for the same payment method and currency. You choose whether to send it each time.

1. Owl shares the bank details in the trade chat. Rabbit checks the amount, currency and account details.
2. Rabbit sends $100 directly to Owl’s bank account.
3. Back in Arket, Rabbit chooses **I’ve sent 100 USD** → **Confirm payment sent**.

On Android or iPhone, you can copy the amount and seller’s message from chat. Check both in your bank app, then return to Arket to confirm payment.

Already sent the money? [Check what your trade room says](../problems/trade-payment.md#i-paid-wheres-my-bitcoin). Don’t pay twice.

## Check payment and release Bitcoin

If you’re selling, check your own bank or payment app for the full amount in the agreed currency. A screenshot or pending transfer isn’t enough.

![The seller sees a reported payment of $100 USD above Release Bitcoin.](../../../../public/assets/help/screens/seller-payment-check.webp "Rabbit has marked $100 as sent. The Bitcoin is still in escrow.")

Once the $100 arrives, Owl chooses **Release Bitcoin**, reviews the amounts and selects **Confirm payment and release**. If the payment is [missing or short](../problems/trade-payment.md#the-buyer-says-they-paid), keep the Bitcoin locked.

## Find your receipt

Once Arket confirms the payout, open **Activity → Trade history**. In this example Rabbit pays a [trading fee](../market/deposits-fees.md) of 1% for taking the offer. Owl pays 0.5% for posting it.

| In sats | Rabbit | Owl |
| --- | ---: | ---: |
| Deposit | 5,000 | 5,000 |
| Trading fee | 1,000 | 500 |
| Deposit returned | 4,000 | 4,500 |

Rabbit receives **104,000 sats** in Arket, including the 100,000 purchased. Owl keeps the **$100** in the bank and gets **4,500 sats** back in Arket. You can follow the individual movements in **Activity → Wallet payments**.
