# Implement rail-aware trade chat in Arket

**Handoff prompt:** Implement this guide in order in the Arket repository. Change the coordinator, wallet, and trade room together. Use the existing trade commands, signer, journal, and Ark SDK. Finish by running the acceptance cases and reporting the results. The app is unpublished. Replace the old trade format and update fixtures directly. A second protocol path, migration of old trades, and resets of existing wallets or databases are outside this change.

**The release test:** A buyer sends a Friday SEPA transfer, marks it sent, and closes the app. On Tuesday the seller sees the agreed credit and releases Bitcoin with the buyer still offline. Neither trader approved a renewal fee. Run the same test with the seller returning just after chat closes. Both releases must work.

This guide defines the implementation scope. Keep dispute renewal, evidence submission, ruling approval, and native Bitcoin execution under their existing rules. The new feature is the chat window, its funding coverage, and timely follow-up for unresolved trades.

## 1. Define the timing policy once

Start in [window.go](../server/internal/market/window.go) and the [shared method catalog](../server/internal/market/catalog.json). The catalog already distinguishes `sepa-instant`, `sepa`, and `swift`. Today a fixed integer duration must satisfy all methods on an offer. Replace that assumption with a list of reviewed method/rule pairs. Retain existing duration choices for unrelated methods. A mixed-method offer must still work.

| Method | Rule to offer | Upper bound for funding checks |
| --- | --- | --- |
| Instant rail | Explicit fast option of 4 hours. Offer an ordinary 24-hour option separately. | Duration chosen for this method |
| Regular SEPA in EUR | Two banking days, capped at six calendar days. | Six days |
| SWIFT | Up to seven days on operator-supported routes whose expected credit and seller confirmation fit. | Duration offered for that route, at most seven days |
| Other catalog methods | Carry forward their existing reviewed fixed-duration policy. | Reviewed duration |

Use deterministic rules. These are proposed implementation defaults where the sketch only gave examples:

- **SEPA.** Use `Europe/Brussels`. Count the first and second eligible dates strictly after the local payment-ready date. Suggest sending by 09:00 on the first and close chat at 18:00 on the second. Skip weekends and EUR TARGET closing days using a versioned calendar shared by Go and TS. These are marketplace timings, not a guarantee about an individual bank. Define the six-day ceiling as 144 elapsed hours. If the calculated close would exceed it, the rail is unavailable for that start time. Do not silently truncate bank processing time. Include only calendar years covered by verified data. [ECB calendar, dates marked as TARGET closing days](https://www.ecb.europa.eu/ecb/contacts/working-hours/html/index.en.html)
- **SWIFT.** The current payment-method ID does not identify a corridor. Advertise configured route profiles with a public route label, applicable currency, allowed timing and any cutoff/calendar constraints. Bind the reviewed profile to the chosen method. Use a working route in fixtures. An unconfigured or out-of-range route cannot be offered as a supported seven-day wire. Keep private account details in the trade conversation.
- **Reserve.** Use 48 hours for participant response and arbiter review, plus the existing 48-hour ruling horizon, plus an operational margin. Use **six hours** as the initial margin for fixtures and the suggested deployment default. Allow an operator to lengthen the review allowance for staffing or holidays before offers are signed. The proposed default total is **102 hours**. This is a product budget, not an Ark constant. The short expiry tolerance used for an immediate spend is a separate check.
- **Authority.** The maker signs the rules for the offered methods. The taker signs the selected method and rule. The sole enforced chat deadline is set once at verified payment readiness. A send-by hint guides bank payment only. It never rejects a late report, awards a deposit, or restarts the clock.

**Done when:** A pure policy test maps Friday 6 March 2026 at 18:00 Brussels time to Monday 9 March at 09:00 and Tuesday 10 March at 18:00 for SEPA. Add holiday, daylight-saving, unsupported-route, and outside-calendar cases. Use fixed instants and expected results shared between Go and TS.

## 2. Bind the rule to the trade and recovery formats

Change [OpenAPI](../api/openapi.yaml), the [wallet network advertisement](../server/internal/httpapi/wallet_network.go), [trade details and payloads](../server/internal/market/funded.go), and the public offer projection. The existing API hardcodes exactly four window classes. Update the corresponding wallet config parser and fixture builders. Run `npm run generate` for Go and TS bindings.

- Use one representation of the policy in each language. A rule needs a method, rule identity and parameters or an immutable policy digest, calendar/route revision where applicable, maximum duration and reserve. Store enough signed data to verify an accepted trade after configuration changes. Keep public offer summaries, saved templates, taker previews, and SQL rows consistent. Revisit the old scalar `trade_window` in [schema.sql](../server/internal/store/schema.sql) and all its readers. If retained as a summary, give it one explicit meaning and keep the signed rule authoritative.
- Follow the normal entry points through `ProposeDraft`, take validation, match stamping and `ApproveObservedPayout`. Change [Go match and timing proofs](../server/internal/market/matchproof.go), their [browser verification](../web/src/trade/model.ts), and [signing documentation](../api/signing.md) together. Domain-separate the changed proof layouts. Bind the selected method/rule to the trade, network, coordinator and generation. Sign the actual payment-ready instant and resolved chat close. Bind the send-by value if persisted or displayed as authoritative.
- Replace the current universal `deadline == readyAt + window` and whole-hour assertions with rule-specific verification. Reject a valid signature copied onto another rule or trade. Retry, reconnect, cancellation/retraction, and archive restore must read the original signed times.
- For calendar or route policies, check availability before locking funds. Budget for possible readiness times through the funding deadline. If readiness slips outside the supported schedule despite preflight, refuse fiat readiness and preserve the existing return/recovery path.

**Done when:** A mixed SEPA Instant / regular SEPA offer can be taken on either method with its own rule. Go and TS reject tampered times, rail, reserve, and calendar revision. A restored funded trade still verifies after operator defaults change.

## 3. Enforce coverage at every funding boundary

Use common coverage helpers in [Go](../server/internal/market/window.go) and [TS](../web/src/trade/terms.ts). Pass Unix seconds through the market code and convert browser milliseconds once at the boundary. The coordinator independently observes actual escrow outputs. Wallet estimates are for selection and display.

```text
publishRequiredUntil = now + publicDuration + fundingWindow
                         + max(chatCap + reserve across offered methods)
takeRequiredUntil    = now + fundingWindow + chosenChatCap + chosenReserve
readyRequiredUntil   = signedChatClose + chosenReserve
```

For example, a seven-day SWIFT trade with the proposed 102-hour reserve needs **11 days and 6 hours** left on each output at payment readiness. For a 24-hour public listing with a 90-minute funding window, the maker bond needs **12 days, 7 hours and 30 minutes** at publication. Reducing just that listing to six hours saves 18 hours of bond lifetime. The person taking it still gets the same seven-day window.

At publication check the maker bond. At match recheck both the maker bond and taker contributions against the selected rule. Before fiat readiness verify the principal and both paired deposits are exact, unspent, unswept, and have known expiries at or beyond `readyRequiredUntil`. Require the buyer’s verified payout over those exact outputs. Use the same readiness instant for pricing the time budget, observing coverage, and signing the clock. Measure from the actual lock expiry, never the provider’s unilateral exit delay.

Trace [PublicationDeadline](../server/internal/market/catalog.go), [TakeCoversMatch and the locked transitions](../server/internal/market/transition.go), [take returns](../server/internal/market/take.go), [API observation and payout](../server/internal/httpapi/trade.go), TS `verifyTakeObservation`, and the wallet’s listing limit. Search for `+30`, `+ 30`, and `30*time.Second` in these paths. Replace the old *window coverage* calculation only. Keep the separate replay, immediate-spend, and return checks. Recheck time-sensitive admissions against the locked row after I/O. Do not apply admission thresholds to an already-authorized release or a losing taker’s return.

**Done when:** One insufficient or unknown lock prevents payment readiness even if the other two have ample coverage. All three exactly at the threshold pass. A late take cannot win using a stale observation. A losing taker can still reclaim their contribution.

## 4. Prepare funds silently, with a zero-sat fee budget

Use [fundTrade](../web/src/wallet/ark.ts), [trade orchestration](../web/src/wallet/trade-runtime.ts), [ordinary SDK maintenance](../web/src/wallet/sdk-maintenance.ts), and the existing wallet worker and durable writer. Run preparation only after Create/Take/Secure approval. Viewing the book or moving a slider must never sign or submit a batch.

1. Reuse eligible, unreserved ordinary wallet funds that already cover the required horizon. Distinguish insufficient balance from insufficient lifetime. A sufficient balance with enough lifetime produces **zero renewal calls**.
2. For a lifetime shortfall, select only the necessary eligible wallet inputs. Scope the SDK maintenance operation to those inputs and the trade horizon. The pinned manager accepts a time threshold, which alone can select unrelated coins. Use the existing maintenance wallet view and SDK settlement path to constrain the actual input set. Price the exact inputs/outputs under the current provider policy. Retain the final zero-deduction check before signing. A positive or unknown fee stops automatic preparation, including when a prior estimate was zero.
3. Sequence maintenance before entering the funding preparation/writer critical section. Existing `fundTrade` sets `this.preparation` and guards other wallet work. Calling general renewal from inside that section can block itself. Use the existing journaled batch and writer reservations. Correlate the preparation attempt to the original funding action across refreshes and restarts. Reconcile a pending batch before doing new work, then re-read observed replacement amounts, spendability and expiry. Revalidate the offer revision, remaining listing time, current selection and user-approved terms before any new funding dispatch.
4. Permit one preparation attempt for a given funding action. If fresh outputs are still too short, stop. If only the public duration is the problem, offer the maker the exact shorter listing with the full chat rule intact and obtain the maker’s approval. Other shortfalls keep payment instructions closed. A confirmed prior contribution stays visible with its supported withdrawal or return action. Never charge either party or Arket for this automatic path.
5. Once payment is ready, preserve the buyer’s original payout and its three inputs through the ordinary trade. Keep existing signed dispute renewal and expressly approved fee recovery available in their existing states. Unknown dispatch results stay with the saved operation. The coordinator gets no general spending or recurring renewal authority.

**Done when:** Test free preparation, positive/unknown fees, changed fees, interrupted registration, an expiring offer during preparation, and two tabs attempting the same take. Assert batch and funding dispatch counts, actual inputs, exact fees and the absence of newly exposed payment instructions on failure.

## 5. Close chat without closing payment or help

- **Server:** Extend `CheckLockedTrade` in [transition.go](../server/internal/market/transition.go). `ApplyTrade` in [store/trade.go](../server/internal/store/trade.go) locks the row and serializes chat with dispute opening. After idempotent receipt lookup, check the verified deadline at that boundary. At `now >= deadline` reject a new message with existing `chat_closed`. A message accepted before expiry whose reply was lost must replay as accepted. Keep transcript reads and authenticated `paid`, `release`, eligible cooperative cancellation, and `dispute` reachable. For a cancellation proposal distinguish pre-readiness from a trade that already has an authenticated clock. Expiry alone does not change the financial state.
- **Client:** Update [offer review](../web/src/trade/OfferWizard.tsx), [presets](../web/src/trade/presets.ts), market/take review, [view predicates](../web/src/trade/view.ts), and [TradeRoom](../web/src/trade/TradeRoom.tsx). Separate readable conversation, writable composer, and eligible dispute actions. Today `canOpenDispute` depends on `conversation`, which depends on writable chat. Show the signed local close with timezone, remove the composer at expiry, and keep the transcript and actions visible. Refresh on resume and handle the server’s final refusal when a stale tab queues a message. If the transfer was already sent, allow reporting it after the deadline. Guide the buyer to seek help before initiating a new transfer after the deadline.
- **Operator:** Persist the earliest verified expiry with the exact lock set at readiness. At chat expiry flag an unresolved trade for follow-up. Make the attention time earlier if a verified expiry leaves less than the review/ruling budget. Use a bounded, restart-safe coordinator scan with indexed due times and idempotent markers keyed to the trade and current lock set. Surface the flag via the [authenticated admin view](../server/internal/httpapi/admin.go) and the existing private updates visible to participants on reconnect. Cover unresolved funded trades and disputes, advance the record after a verified replacement, and retire it at observed settlement. The monitor flags cases for people. It never signs, invents evidence, or starts a payout.

**Done when:** At the exact same deadline, an additional chat write is refused, the saved transcript is readable, Get help is enabled on a fully secured unresolved trade, and a valid late payment report/release still works. With both browsers closed, the coordinator flags the trade exactly once across restart.

## 6. Prove the normal flow and failure paths

Extend the existing suites. Use local fixtures and a disposable database, with deterministic application and store clocks. The fixture API clock and the locked store clock currently come from different places. Test the exact boundary at both without adding a mainnet clock override.

| Exercise | Where to start | Passing observation |
|---|---|---|
| Calendar, consent, coverage, and restart | [Window binding](../server/internal/httpapi/window_binding_test.go), [Go window policy](../server/internal/market/window_test.go), [browser policy](../web/src/trade/terms.test.ts) | Tampered terms fail. Holiday and DST vectors agree. Restored deadlines survive policy changes. |
| No unexpected charge or duplicate work | [Funding selection](../web/src/wallet/ark-funding.test.ts), [SDK maintenance fixture](../web/test/sdk-maintenance.ts) | Sufficient funds skip renewal. A free batch resumes once. A positive fee, unknown outcome or reserved input never becomes a second submission. |
| Chat race and late settlement | [Trade API](../server/internal/httpapi/trade_test.go), [trade browser fixture](../web/test/trade.spec.ts) | A racing message is included at most once or refused. Read-only chat keeps help visible. Close the buyer’s browser after the paid receipt, release from the seller’s browser after the deadline, and independently observe the payout. |
| Maker and taker UX | [Offer wizard](../web/test/offer-wizard.spec.ts), [availability](../web/test/offer-availability.spec.ts) | Each method displays its own rule. Explicitly shortening a listing preserves the accepted trade duration. Closing the listing does not return the bond automatically. |

From the repository root:

```sh
npm run generate
npm run typecheck
(cd server && go test ./internal/market)
npm run test:browser -- trade.spec.ts offer-wizard.spec.ts offer-availability.spec.ts
bash scripts/check.sh
(cd server && go build -tags arket_mainnet ./...)
```

The [full check script](../scripts/check.sh) provisions disposable PostgreSQL and relay services for the integration tests. An HTTP test run that skipped for lack of `ARKET_TEST_DATABASE_URL` does not verify the locked transition. Keep production admission settings as they are. Update [CONTRACTS.md](../CONTRACTS.md), [ARCHITECTURE.md](../ARCHITECTURE.md) and the affected in-app help when the tests pass. Report the actual tests run, any skips, and which SWIFT profiles have been configured or qualified.
