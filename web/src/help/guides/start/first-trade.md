# Before your first trade

Herb Rabbit wants to buy 100,000 sats from Sofa Owl for $100. Rabbit will pay by bank transfer. So why does Rabbit need Bitcoin in Arket before buying any?

## Get your wallet ready

In this example, each trader locks a [5% deposit](../market/deposits-fees.md) of 5,000 sats. Rabbit needs only the deposit in Arket. Owl also needs the 100,000 sats for sale.

1. Choose **Create wallet**, save your recovery phrase and set a password. If you’ve used Arket before, unlock your wallet or [restore it](../wallet/backups.md#move-to-a-new-device).
2. Open **Receive** on Home. You can [fund your wallet](../wallet/receive.md) from another Ark wallet, over Lightning or with an on-chain deposit.
3. Check your available balance. If you’re short, you can also [add the missing sats from the offer](../wallet/receive.md#fund-a-trade). Allow for any fees.

> Trading on **Mutinynet**? Use test sats and simulate the bank transfer. Never send real money.

## Find or post an offer

Owl chooses **Sell Bitcoin** on Home and posts an offer. Owl is the **maker**, the person who created the offer, and locks the 5,000-sat deposit to publish it.

Rabbit chooses **Buy Bitcoin** and finds Owl’s offer in Market. By accepting, Rabbit becomes the **taker**. You can [post your own offer](../market/create-offer.md) whether you’re buying or selling.

Before you take an offer, check the price, currency, payment method and instructions. Will the seller have time to receive and check the money? A 24-hour window might be fine for an instant transfer but too short for a wire sent on Friday.

## Secure the trade

Rabbit chooses **Lock 5,000 sats and accept offer**. In the review, you can tap **Sign** to [inspect the transaction](../how/behind-a-trade.md). If the maker included instructions, read them and tick the box if you agree.

![A buyer reviews a 5,000-sat deposit and a 24-hour payment window.](../../../../public/assets/help/screens/buyer-lock-review.webp "You can change your name and portrait together before you accept.")

The offer stays open to everyone during review. Rabbit confirms with **Lock 5,000 sats to escrow**. If someone else wins the match, Rabbit’s [signed return](../how/escrow-movements.md#what-does-each-signature-do) covers the full deposit.

When Rabbit matches, Owl’s funding clock starts.

1. Owl opens **Your trades → In progress** and selects the trade with Rabbit.
2. Owl chooses **Lock 100,000 sats**, then **Confirm and secure trade**. Arket moves the original deposit into escrow along with the Bitcoin for sale. Owl only puts down the deposit once.

If Owl [turned on automatic funding](../market/create-offer.md#can-my-wallet-fund-a-sale-automatically) before creating this fixed-amount offer, the unlocked wallet can handle both steps. Check that funding completes in time. [Missing the deadline](../problems/trade-payment.md#how-do-i-recover-locked-funds) can cost you your deposit.

**What if the buyer posted the offer?** The seller locks the deposit and the Bitcoin for sale together when accepting. The buyer needs to open Arket before the deadline and leave it unlocked until the wallet secures the deposit automatically.

## Pay the seller

Wait until **I’ve sent** is enabled before paying. Chat can open earlier.

Rabbit keeps the wallet unlocked. It checks both deposits and the Bitcoin for sale, then signs the agreed payout. The clock starts when Arket verifies it. In this example, they have 24 hours.

1. Owl shares the bank details in the trade chat. Rabbit checks the amount, currency and account details.
2. Rabbit sends $100 directly to Owl’s bank account.
3. Back in Arket, Rabbit chooses **I’ve sent 100 USD** → **Confirm payment sent**. This also approves the same payout if [escrow renews](../how/behind-a-trade.md#what-happens-when-escrow-renews) while Rabbit is offline.

On Android or iPhone, the buyer can copy the exact amount and the seller’s message from the payment chat. Check both in your bank app. Arket can reopen the same trade when you return. You still need to confirm that you sent the payment.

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
