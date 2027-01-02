# Trade chat, payment windows and escrow coverage

Arket counts elapsed hours, including weekends and holidays. The examples below assume a steady local UTC offset.

## 1. Timing policy

The maker selects payment methods and reviews their durations. The taker chooses one method. The fastest offered category determines the maker’s funding choices. A match starts the funding clock. Both traders can write at match. Buyer messages go through immediately. Seller messages stay pending until the payment window opens, even if the seller locked the Bitcoin earlier.

| Payment method | Built-in payment window | What to check |
| --- | --- | --- |
| SEPA Instant | 6 hours by default, selectable from 4 to 24 | EUR only |
| Regular SEPA | 48 hours | EUR only, with a 48-hour floor even under a custom policy |
| SWIFT | Disabled until configured | One route per supported currency, with a label and 24–168 whole hours |
| Other methods | Instant 6 hours, regular 24, slow 72 | Review the selected method’s minimum, default and maximum |

The [coordinator settings](setup.md#payment-windows-and-maker-deposits) can change these defaults for new offers. By default chat closes at the payment deadline. A positive `payment.chat_hours` for the selected category gives chat its own duration. Either deadline can come first.

**Friday example.** A regular SEPA trade ready on Friday 6 March 2026 at 18:00 CET reaches its default payment and chat deadlines on Sunday 8 March at 18:00 CET. Tuesday credit can still be reported and released. To allow until Tuesday up front, the operator must enable a 96-hour SEPA window and the maker must offer it.

See the [catalog](../server/internal/market/catalog.json), [window settings](../server/internal/market/window.go), [coordinator timing](../server/internal/market/payment_timing.go) and [wallet timing](../web/src/trade/payment-timing.ts).

## 2. Signed terms and readiness

The maker signs the method options, including each payment duration, applicable chat override, reserve and any SWIFT profile. The taker accepts those terms and signs the selection. The [match proof](../server/internal/market/matchproof.go) authenticates the match and funding deadline. The selected method’s signed option governs payment even when the offer lists several methods.

Before fiat payment, the buyer’s unlocked wallet checks both escrow outputs and signs the exact payout. The seller’s output holds the sale amount and seller deposit. The buyer’s holds the buyer deposit. When both participants approve immediate readiness and one transaction funds both sides, the coordinator verifies both outputs and signs the timing proof at match. Otherwise it signs the proof after verifying the payout and observed funds. Both wallets derive the chat deadline from the same start time. Chat visibility alone gives no permission to pay. Wait for the wallet to finish checking the payout before sending money. A buyer can still report money already sent.

Reloads, later configuration changes and escrow renewal preserve the original deadlines. See [trade transitions](../server/internal/market/transition.go), [wallet verification](../web/src/trade/model.ts) and [signing formats](../api/signing.md).

## 3. Required lifetime of both escrow outputs

The default reserve is 102 hours. The design allowed 48 hours for response and review, 48 hours for a ruling and six hours of margin. This reserve gives time for follow-up. It sets no automatic award or guaranteed response time.

```text
method coverage = max(payment duration, chat duration)
at publication  = listing + funding + longest offered coverage + reserve
at match        = funding + selected coverage + reserve
at readiness    = selected coverage + reserve
```

A seven-day SWIFT option with matching chat and the default reserve needs **11 days and 6 hours** remaining at readiness. A 24-hour listing with a three-hour funding window needs **12 days and 9 hours** at publication. Reducing that listing to six hours saves 18 hours of deposit lifetime.

The [wallet](../web/src/wallet/contribution-coverage.ts) checks input lifetimes. The coordinator independently checks [publication](../server/internal/market/catalog.go), [match and readiness](../server/internal/market/transition.go). A missing expiry or insufficient lifetime on either output blocks readiness. Bitcoin exit delays serve a separate purpose.

## 4. Funding and free renewal

Reviewing an offer keeps it visible and open to everyone. Once the user approves funding, the [wallet](../web/src/wallet/ark.ts) prefers eligible unreserved funds that already cover the required time. If needed, [wallet maintenance](../web/src/wallet/sdk-maintenance.ts) can refresh selected ordinary inputs at zero cost. The wallet checks the replacements again. If the funds still expire too soon, the maker may be offered a shorter listing or payment window for review.

The coordinator confirms one funded match. Eligible automatic buy and fixed sell offers can fund both contributions in one transaction. A seller who posted the offer must still have the original sale output prepared with the deposit. Shared or later sale funds use separate pairing. If a joint transaction settles without a valid match, the taker’s signed return covers both contributions. With separate funding it covers the taker’s full contribution, including the principal if they are selling.

For immediate joint readiness the taker authorizes one free renewal of both outputs in the take. Otherwise the buyer supplies it at readiness. Each replacement pair needs its own authorization for another renewal. A paid renewal requires separate consent. Before a payment report, the buyer’s wallet can replace the payout after renewal. Once the buyer reports payment and an exact payout or verified renewal is available, [the seller can release after confirming receipt](../ARCHITECTURE.md#release-after-payment) with the buyer offline. Both release paths check the agreed recipients, amounts and fees.

## 5. Message delivery, read receipts and closure

Before payment readiness a seller can still cancel alone. The wallet signs each encrypted message with the current generation in `holdForPayment`. The [coordinator](../server/internal/store/pending_chat.go) stores it privately until the verified payout opens payment. It then appends unexpired messages in order after the latest shared message, even if the seller is offline. A different departure from `matched` discards them. Pending messages expire at the funding deadline and never enter notifications, the shared cursor or dispute evidence while held.

**Pending** means the message is waiting to go out. **Sent** means it has entered the shared transcript. **Read** means the other participant’s wallet acknowledged that exact message. The [wallet](../web/src/trade/useChatReadReceipts.ts) checks that the text is visible in the focused, unlocked room. Alerts, transcript fetches and background refreshes send no read receipt. Turning off **Settings → Wallet settings → Read receipts** disables sending and showing receipts on that device.

At the signed chat deadline, [the room](../web/src/trade/TradeRoom.tsx) becomes read-only. A cancellation request preserves the previous state’s chat permissions and deadline. The [store](../server/internal/store/trade.go) checks prior receipts before admitting a command under the trade lock. New messages at or after the deadline fail with `chat_closed`. Replaying an accepted message can retrieve its original receipt.

**Money already sent?** Report it even if chat has closed. The seller should release only after verifying full receipt. If the payment window has elapsed and no money has moved, review the options under **Resolve this trade** before starting a transfer. Expiry alone leaves the Bitcoin locked.

Disputes require secured escrow and the original funding deadline to have passed. Opening one freezes the transcript. Each trader can send one statement with the complete saved chat or none. The ruling identifies who may approve the payout with the arbitrator. See [dispute handling](../ARCHITECTURE.md#dispute-allocation-approval-and-activity).

The [follow-up scheduler](../server/internal/market/payment_timing.go) uses the earliest escrow expiry less the reserve, initially capped at the payment deadline when one exists. A verified renewal recalculates follow-up from the replacement expiry. A separate chat deadline alone never triggers a payment. The [coordinator scan](../server/internal/store/follow_up.go) flags unresolved cases and records a private event without changing the financial revision.

## 6. Verification

| Exercise | Coverage |
| --- | --- |
| Method options and signed deadlines | [Go policy](../server/internal/market/window_test.go), [match proofs and reserve](../server/internal/market/payment_timing_test.go), [wallet calculations](../web/src/trade/payment-timing.test.ts) |
| Funding and lifetime | [Wallet selection](../web/src/wallet/ark-funding.test.ts), [offer availability](../web/test/offer-availability.spec.ts), [competing takes](../web/test/direct-take.ts) |
| Joint funding and recovery | [Both maker roles and signed returns](../web/src/wallet/joint-consent.test.ts) |
| Message delivery and visibility | [Private holds](../server/internal/httpapi/pending_chat_test.go), [payment readiness](../web/test/trade.spec.ts), [early cancellation](../web/test/early-cancel.spec.ts), [visible read receipts](../web/test/market-reads.spec.ts) |
| Locked deadline, follow-up and renewal | [PostgreSQL acceptance](../server/internal/httpapi/window_binding_test.go) |
| Review, reload and late payment | [Offer wizard](../web/test/offer-wizard.spec.ts), [payment window](../web/test/payment-window.spec.ts) |

From a [prepared checkout](setup.md#local-development), run the focused policy and browser checks below. The full [check script](../scripts/check.sh) supplies PostgreSQL and relay fixtures. A skipped database test leaves the locked transition unverified.

```sh
(cd server && go test ./internal/market)
npm run test:browser -- payment-window.spec.ts offer-wizard.spec.ts offer-availability.spec.ts
```

For a release rehearsal, report the Friday payment, close the buyer’s wallet after confirmation and release from the seller’s wallet after chat closes. Verify the payout independently. Repeat after a free renewal. See [local provider qualification](setup.md#local-escrow-regtest) for the separate funded cases.
