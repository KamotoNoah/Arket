# How does renewal work?

Each Ark output has an expiry date. Renewal moves the sats into a new output with a later expiry and the same spending rules.

## I see a renewal in Activity

For a completed renewal, open **Activity → Wallet payments** and choose **View receipt**. The amount shown is how many sats moved into fresh [Ark outputs](../how/ark.md).

Your unlocked, connected wallet can renew eligible funds automatically for free, including during a trade you approve. If a payment blocks renewal, [check that payment](balance.md#did-my-wallet-payment-go-through) first.

If a renewal would return less than the minimum, your wallet can combine those sats with other eligible funds in a later batch.

## Which funds can the renewal service cover?

Arket automatically registers eligible wallet addresses so Arkade can renew funds while your wallet is closed. You can manage **Allow Arkade to renew funds** in **Settings → Wallet settings**. If registration fails, choose **Retry registration**.

The Ark operator can sign offline renewals without you. It never gets your wallet keys. You trust its software to return the funds to your wallet and charge at most **1,000 sats** per renewal. Trade escrow has separate signing rules.

Turning this off stops new registrations. Addresses already registered keep their existing terms. Open Arket regularly so it can renew any funds the service doesn’t cover.

## What happens when escrow renews?

Wallet renewal skips sats reserved for payments and trades. Trade escrow renews separately. The amounts, recipients and payment deadline stay the same. If you’ve already reported payment, **don’t pay again**.

When both sides fund together and payment opens at match, the person accepting the offer approves the first free renewal. Otherwise the buyer approves it. Either trader’s unlocked wallet can approve later free renewals automatically.

If the provider requires a fee, choose **Review escrow renewal fee** or, during a dispute, **Review required escrow renewal**. Check the cost before approving. The fee comes from the approving trader’s wallet. The amounts in escrow stay intact.

### Inspect: What happens to the signed payout?

Renewal replaces both escrow outputs. Before the buyer reports payment, their unlocked wallet prepares a fresh payout automatically. Confirming **I’ve sent** authorizes the same payout after renewal. Once the seller receives the full payment, they can release the Bitcoin with Arket’s arbitrator and the Ark provider.

![The payment window ends first. The renewal window opens 48 hours before the earliest Ark output expires.](../../../../public/assets/help/diagrams/escrow-clocks.svg)

### Inspect: Why is my renewal pending?

Arket can retry an approved renewal if the connection drops. If the batch may already be signed, Arket waits for confirmation from Ark. After a long outage, either trader may need to unlock their wallet to refresh the approval. Keep the original trade open.

### Inspect: What if Ark changes its signing key?

Open the latest Arket version and unlock your wallet. One trader can authorize the move while Ark still accepts the old key. The recipients, amounts and payment deadline stay the same. Wait for the trade to say it’s ready before sending money.
