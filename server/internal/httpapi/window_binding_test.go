package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/deployment"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/jackc/pgx/v5/pgtype"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

// Current-format trades execute only on their exact signed window and its one
// authenticated readiness clock. A draft without a concrete four-hour-or-longer
// window inside the advertised ceiling has no execution meaning; a match must
// consent to the offer's row value and fixes the amount and duration without
// starting the clock. The first verified payout commit that funds the trade
// stamps paymentReadyAt and deadline = paymentReadyAt + window with a
// coordinator signature. Paid and release re-verify that proof inside the
// locked store transition, after exact command replay, so an accepted receipt
// stays replayable while a zero, missing or forged proof never executes.
// The agreed time having passed is not a rejection: expiry proves neither
// payment nor nonpayment. Tampering with either stored copy is a conflict.

func TestTradeWindowConsentAndStamping(t *testing.T) {
	db, _ := setup(t)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	cmd := walletfixture.Command(t.Context(), `import {tradeCryptoFixture} from './web/test/trade-fixture.ts';const f=await tradeCryptoFixture('buyer',process.argv[1],undefined,undefined,false);try{process.stdout.write(JSON.stringify({trade:f.trade,checkpoint:f.checkpointTapscript}));}finally{f.close();}`, authority.PublicKey)
	raw, err := cmd.Output()
	if err != nil {
		t.Fatal("public SDK fixture failed")
	}
	var fixture struct {
		Trade      wire.Trade
		Checkpoint string
	}
	if json.Unmarshal(raw, &fixture) != nil {
		t.Fatal("invalid fixture")
	}
	d, _ := market.ReadDetails(fixture.Trade)
	authority.CheckpointScript = fixture.Checkpoint
	reader := &tradeIndexer{}
	api := &API{Store: db, Hub: &Hub{}, Origin: "http://arket.test", Fixture: true, TradeAuthority: authority, Ark: &ark.Observer{Indexer: reader}, WalletNetwork: &wire.WalletNetwork{Signer: "02" + d.Operator}}
	server := httptest.NewServer(api.testHandler(nil))
	defer server.Close()
	maker, taker := newBrowser(t, server), newBrowser(t, server)
	d.Maker.Actor = maker.actor
	d.Taker.Actor = taker.actor
	var receipt wire.Receipt
	const description = "Use the agreed account.\nLeave the reference blank."
	draft := tradeSigned(maker, wire.Trade{Id: fixture.Trade.Id, Revision: "0"}, "draft", market.TradePayload{
		Minimum: "100000", Principal: "100000", Fiat: "10000", MakerRole: "buyer", Generation: d.Generation,
		Person: &d.Maker, LatestMatchAt: d.LatestMatchAt, ContractDescription: description,
	})
	maker.call(t, "command", draft, 200, &receipt)
	listed0 := receipt.Trade
	if listed0.TradeWindow == nil || *listed0.TradeWindow != 86400 {
		t.Fatalf("listed offer row window = %#v, want the signed 86400", listed0.TradeWindow)
	}

	// Each method must have an explicit payment duration before signing.
	blocked := draft.Command
	blocked.Payload = windowPayload(t, blocked.Payload, func(p *market.TradePayload) { p.PaymentOptions[0].Seconds = 0 })
	blocked.CommandId = randomToken()[:8] + "-0000-4000-8000-" + randomToken()[:12]
	blockedSignature := hex.EncodeToString(ed25519.Sign(maker.key, market.TradeCommandBytes(blocked)))
	maker.call(t, "command", wire.SignedTradeCommand{Command: blocked, Signature: blockedSignature}, 400, nil)

	locked := d.Locks[0]
	reader.coins = []types.Vtxo{{Outpoint: types.Outpoint{Txid: locked.Txid, VOut: locked.Vout}, Script: locked.Script, Amount: uint64(locked.Value), ExpiresAt: time.Now().Add(30 * 24 * time.Hour)}}
	receipt = publishFixtureOffer(t, maker, listed0, locked)
	listed := receipt.Trade
	payload := taker.fundFixtureTake(t, listed, reader, listed.FiatMinor, nil)
	for _, acceptance := range []string{"", blockedSignature} {
		payload.AcceptedDescription = acceptance
		taker.call(t, "take", wire.TakeRequest{Phase: "prepare", Signed: signFixtureTrade(taker, listed, "match", payload)}, 409, nil)
	}
	payload.AcceptedDescription = draft.Signature
	for _, method := range []string{"", "wise"} {
		wrong := payload
		wrong.PaymentMethod = method
		taker.call(t, "take", wire.TakeRequest{Phase: "prepare", Signed: signFixtureTrade(taker, listed, "match", wrong)}, 409, nil)
	}
	for _, window := range []int64{0, 3600, 48 * 3600} {
		wrong := payload
		wrong.PaymentOptions = slices.Clone(payload.PaymentOptions)
		wrong.PaymentOptions[0].Seconds = window
		taker.call(t, "take", wire.TakeRequest{Phase: "prepare", Signed: signFixtureTrade(taker, listed, "match", wrong)}, 409, nil)
	}
	exact := taker.prepareFixtureTake(t, listed, payload)
	// The row window and signed terms must agree.
	setTradeWindow(t, db, listed.Id, 0)
	taker.call(t, "command", exact, 409, nil)
	setTradeWindow(t, db, listed.Id, 86400)

	before := time.Now().Unix()
	taker.call(t, "command", exact, 200, &receipt)
	matched := receipt.Trade
	m, err := market.ReadDetails(matched)
	if err != nil {
		t.Fatal("invalid matched details")
	}
	if m.ContractDescription != description {
		t.Fatalf("matched instructions changed: %q", m.ContractDescription)
	}
	if m.MatchedAt < before || m.OfferWindow() != 86400 || m.PaymentReadyAt != 0 || m.Deadline != 0 || m.TimingProof != nil {
		t.Fatalf("matched terms %#v, want match history only and no payment clock", m)
	}
	// The stamp arrives authenticated: without the coordinator's proof the
	// same arithmetic would be nothing but a guess.
	if err := market.VerifyMatch(matched.Id, m, m.Arbiter); err != nil {
		t.Fatalf("honest match proof rejected: %v", err)
	}
	// Funding starts the clock once and signs it; a funded trade without that
	// proof is invalid state, never permission to execute.
	if err := market.VerifyTiming(matched.Id, m, m.Arbiter); err == nil {
		t.Fatal("a merely matched trade must not carry a payment window")
	}
}

func TestTradeTimingProofFailsClosedInLockedTransitions(t *testing.T) {
	// A paired, funded trade with the maker's early payout and the taker's
	// exact release authorization: settlement could legally execute the whole
	// time. Paid and release share one locked-transition guard, so the release
	// side exercises both the exact-terms and the readiness-proof checks.
	f := fundedCancellation(t, "buyer", "payment_sent")
	setTradeWindow(t, f.db, f.trade.Id, 86400)
	current := f.current()
	open, err := market.ReadDetails(current)
	if err != nil {
		t.Fatal(err)
	}
	if open.TimingProof == nil || open.PaymentReadyAt <= 0 || open.Deadline != open.PaymentReadyAt+open.SelectedPayment().Seconds {
		t.Fatalf("funded fixture must carry its readiness clock: %#v", open)
	}
	release := func(expected int) {
		t.Helper()
		f.seller.call(t, "command", tradeSigned(f.seller, f.current(), "release", releaseApproval(t, f.release)), expected, nil)
	}

	// While the trade could still legally release, tampering either stored
	// copy of the terms conflicts inside the same locked transition.
	setTradeWindow(t, f.db, f.trade.Id, 0)
	release(409)
	setTradeWindow(t, f.db, f.trade.Id, 86400)
	short := open
	short.PaymentOptions = slices.Clone(open.PaymentOptions)
	short.PaymentOptions[0].Seconds = 43200
	settleDetails(t, f.db, f.trade.Id, &short)
	release(409)

	// The clock itself: arithmetic alone is not authentication. Moving the
	// readiness time and deadline together keeps deadline == readyAt + window,
	// yet only the coordinator's signature tells the true clock from a forged
	// one; a stripped proof and a proof re-signed by another key are equally
	// non-executable.
	shifted := open
	shifted.PaymentReadyAt += 3600
	shifted.Deadline += 3600
	settleDetails(t, f.db, f.trade.Id, &shifted)
	release(409)
	stripped := open
	stripped.TimingProof = nil
	settleDetails(t, f.db, f.trade.Id, &stripped)
	release(409)
	impostor, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	forged, err := impostor.SignTiming(context.Background(), f.trade.Id, open, open.PaymentReadyAt)
	if err != nil {
		t.Fatal(err)
	}
	reSigned := open
	reSigned.TimingProof = &forged
	reSigned.Deadline = forged.Deadline
	settleDetails(t, f.db, f.trade.Id, &reSigned)
	release(409)
	// A window below the product floor is never a valid clock.
	undercut := open
	undercut.PaymentOptions = slices.Clone(open.PaymentOptions)
	undercut.PaymentOptions[0].Seconds = 3600
	settleDetails(t, f.db, f.trade.Id, &undercut)
	release(409)
	// The payout and readiness proof alone predate the buyer's payment.
	unreported := open
	unreported.PaymentReport = nil
	settleDetails(t, f.db, f.trade.Id, &unreported)
	release(409)

	// The tampered trade never executed: restoring the accepted terms returns
	// it to its normal lifecycle.
	settleDetails(t, f.db, f.trade.Id, &open)
	release(200)
	if state := f.current().State; state != "releasing" && state != "completed" {
		t.Fatalf("state after restored-term release = %s", state)
	}
}

func TestReleaseAndPaymentReportingSurviveTheAgreedTimePassing(t *testing.T) {
	// The agreed time passing records that the window elapsed; it proves
	// neither payment nor nonpayment. Both the buyer's payment report and the
	// seller's exact normal release stay available, under every other state,
	// signature and conflict check.
	f := fundedCancellation(t, "buyer", "funded")
	setTradeWindow(t, f.db, f.trade.Id, 86400)
	open, err := market.ReadDetails(f.current())
	if err != nil {
		t.Fatal(err)
	}
	chat := tradeSigned(f.buyer, f.current(), "chat", market.TradePayload{
		Cipher: strings.Repeat("a", 100), Commitment: strings.Repeat("11", 32),
	})
	f.buyer.call(t, "command", chat, 200, nil)
	passed := open
	passed.PaymentReadyAt = time.Now().Unix() - 86400
	timing, err := f.authority.SignTiming(context.Background(), f.trade.Id, passed, passed.PaymentReadyAt)
	if err != nil {
		t.Fatal(err)
	}
	passed.TimingProof, passed.Deadline = &timing, timing.Deadline
	if passed.Deadline > time.Now().Unix() {
		t.Fatalf("elapsed fixture deadline %d is not in the past", passed.Deadline)
	}
	settleDetails(t, f.db, f.trade.Id, &passed)
	f.buyer.call(t, "command", chat, 200, nil)
	lateChat := tradeSigned(f.seller, f.current(), "chat", market.TradePayload{
		Cipher: strings.Repeat("b", 100), Commitment: strings.Repeat("22", 32),
	})
	f.seller.call(t, "command", lateChat, 409, nil)
	var transcript []wire.SignedTradeCommand
	f.seller.call(t, "chat", map[string]any{"id": f.trade.Id}, 200, &transcript)
	if len(transcript) != 1 || transcript[0].Command.CommandId != chat.Command.CommandId {
		t.Fatalf("read-only transcript differs: %+v", transcript)
	}
	// The buyer can still report a payment already sent.
	late := f.current()
	f.buyer.call(t, "command", tradeSigned(f.buyer, late, "paid", paymentApproval(t, late)), 200, nil)
	if state := f.current().State; state != "payment_sent" {
		t.Fatalf("state after late payment report = %s", state)
	}
	// The seller can still approve the exact normal payout after verifying
	// receipt, and the accepted receipt stays replayable afterwards.
	for _, field := range []string{"operation", "digest", "duplicate"} {
		approval := releaseApproval(t, f.release)
		switch field {
		case "operation":
			approval.Operation = strings.Repeat("01", 32)
		case "digest":
			approval.PayoutDigest = strings.Repeat("02", 32)
		case "duplicate":
			approval.Payout = &f.release
		}
		f.seller.call(t, "command", tradeSigned(f.seller, f.current(), "release", approval), 409, nil)
	}
	release := tradeSigned(f.seller, f.current(), "release", releaseApproval(t, f.release))
	f.seller.call(t, "command", release, 200, nil)
	if state := f.current().State; state != "releasing" && state != "completed" {
		t.Fatalf("state after release past the agreed time = %s", state)
	}
	f.seller.call(t, "command", release, 200, nil)
}

func settleDetails(t *testing.T, db *store.Store, id string, d *market.TradeDetails) {
	t.Helper()
	encoded, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.Pool.Exec(context.Background(), `UPDATE arket_v1.trades SET details=$2 WHERE id=$1`, tradeUUID(id), encoded); err != nil {
		t.Fatal(err)
	}
}

func setTradeWindow(t *testing.T, db *store.Store, id string, window int) {
	t.Helper()
	if _, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.trades SET trade_window=$2 WHERE id=$1`, tradeUUID(id), window); err != nil {
		t.Fatal(err)
	}
}

func tradeUUID(id string) pgtype.UUID {
	var u pgtype.UUID
	if u.Scan(id) != nil {
		panic("invalid trade id " + id)
	}
	return u
}

func windowPayload(t *testing.T, raw string, edit func(*market.TradePayload)) string {
	t.Helper()
	var p market.TradePayload
	if json.Unmarshal([]byte(raw), &p) != nil {
		t.Fatal("invalid command payload")
	}
	edit(&p)
	encoded, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func TestReadinessAfterGenuineCancellationUndoAlwaysGetsANewProof(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		for _, action := range []wire.TradeCommandAction{"decline", "retract"} {
			t.Run(role+"/"+string(action), func(t *testing.T) {
				t.Parallel()
				f := fundedCancellation(t, role, "matched")
				cancelled := tradeSigned(f.seller, f.trade, "cancel", market.TradePayload{PreviousState: "matched", Payout: &f.refund})
				var receipt wire.Receipt
				f.seller.call(t, "command", cancelled, 200, &receipt)
				actor := f.buyer
				if action == "retract" {
					actor = f.seller
				}
				actor.call(t, "command", tradeSigned(actor, receipt.Trade, action, market.TradePayload{}), 200, &receipt)
				before, _ := market.ReadDetails(receipt.Trade)
				if receipt.Trade.State != "matched" || before.Cancellation != nil || before.TimingProof != nil {
					t.Fatal("cancellation did not return to pre-readiness state")
				}
				f.buyer.call(t, "command", tradeSigned(f.buyer, receipt.Trade, "payout", market.TradePayload{Payout: &f.release, Refresh: f.refresh, Generation: before.Generation, Locks: before.Locks}), 200, &receipt)
				ready, _ := market.ReadDetails(receipt.Trade)
				if receipt.Trade.State != "funded" || ready.ReadinessRenewal == nil || ready.TimingProof == nil || ready.PaymentReadyAt == 0 || ready.Deadline != ready.PaymentReadyAt+ready.SelectedPayment().Seconds {
					t.Fatal("funding after cancellation lost its timing proof")
				}
				if market.VerifyTiming(receipt.Trade.Id, ready, f.authority.PublicKey) != nil {
					t.Fatal("new proof is not signed by the current coordinator")
				}
			})
		}
	}
}

func TestPaymentReadinessRequiresLifetimeOnEveryContribution(t *testing.T) {
	f := fundedCancellation(t, "buyer", "matched")
	d, err := market.ReadDetails(f.trade)
	if err != nil {
		t.Fatal(err)
	}
	f.buyer.call(t, "command", tradeSigned(f.buyer, f.trade, "payout", market.TradePayload{Payout: &f.release}), 409, nil)
	command := tradeSigned(f.buyer, f.trade, "payout", market.TradePayload{Payout: &f.release, Refresh: f.refresh, Generation: d.Generation, Locks: d.Locks})
	for i := range f.reader.coins {
		for _, expiry := range []time.Time{{}, time.Now().Add(time.Duration(d.SelectedPayment().Seconds) * time.Second)} {
			f.reader.mu.Lock()
			f.reader.coins[i].ExpiresAt = expiry
			f.reader.mu.Unlock()
			f.buyer.call(t, "command", command, 409, nil)
			if trade := f.current(); trade.State != "matched" || trade.Revision != f.trade.Revision {
				t.Fatal("short lifetime changed trade readiness")
			}
		}
		f.reader.mu.Lock()
		f.reader.coins[i].ExpiresAt = time.Now().Add(30 * 24 * time.Hour)
		f.reader.mu.Unlock()
	}
	var receipt wire.Receipt
	f.buyer.call(t, "command", command, 200, &receipt)
	if receipt.Trade.State != "funded" {
		t.Fatal("verified lifetime did not enable payment")
	}
}

func TestEscrowFollowUpSurvivesRetry(t *testing.T) {
	f := fundedCancellation(t, "buyer", "payment_sent")
	d, err := market.ReadDetails(f.current())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	d.FollowUpAt = now
	settleDetails(t, f.db, f.trade.Id, &d)
	original := f.current()
	ctx := context.Background()
	for _, at := range []int64{now - 1, now, now + 1} {
		if err := f.db.FlagEscrowFollowUps(ctx, at); err != nil {
			t.Fatal(err)
		}
	}
	current := f.current()
	d, err = market.ReadDetails(current)
	if err != nil || d.FollowUpFlaggedAt != now || current.Revision != f.trade.Revision {
		t.Fatalf("unexpected follow-up marker or revision: %d / %s (%v)", d.FollowUpFlaggedAt, current.Revision, err)
	}
	var before, after map[string]json.RawMessage
	if json.Unmarshal([]byte(*original.Details), &before) != nil || json.Unmarshal([]byte(*current.Details), &after) != nil {
		t.Fatal("invalid trade details")
	}
	delete(after, "followUpFlaggedAt")
	if !reflect.DeepEqual(before, after) {
		t.Fatal("follow-up changed the bytes of other trade fields")
	}
	var count int
	if err := f.db.Pool.QueryRow(ctx, `SELECT count(*) FROM arket_v1.events
		WHERE trade_id=$1 AND action='escrow_follow_up' AND cardinality(audience)=2`, f.trade.Id).Scan(&count); err != nil || count != 1 {
		t.Fatalf("follow-up event count %d (%v)", count, err)
	}
}

func TestQuietRenewalPreservesPaymentReportAndClock(t *testing.T) {
	t.Run("payment sent", func(t *testing.T) { renewReportedPayment(t, false) })
	t.Run("pending cancellation", func(t *testing.T) { renewReportedPayment(t, true) })
}

func renewReportedPayment(t *testing.T, pending bool) {
	f := fundedCancellationFixture(t, "buyer", "matched", "", true, true)
	d, _ := market.ReadDetails(f.trade)
	var ready wire.Receipt
	f.buyer.call(t, "command", tradeSigned(f.buyer, f.trade, "payout", market.TradePayload{Generation: d.Generation, Locks: d.Locks, Payout: &f.release, Refresh: f.refresh}), 200, &ready)
	var sent wire.Receipt
	f.buyer.call(t, "command", tradeSigned(f.buyer, ready.Trade, "paid", paymentApproval(t, ready.Trade)), 200, &sent)
	before, _ := market.ReadDetails(sent.Trade)
	var proposal wire.SignedTradeCommand
	var receipt []byte
	if pending {
		proposal = tradeSigned(f.seller, sent.Trade, "cancel", market.TradePayload{PreviousState: "payment_sent", Payout: &f.refund})
		receipt = f.seller.call(t, "command", proposal, 200, nil)
		if f.current().State != "cancelling" {
			t.Fatal("missing pending cancellation before renewal")
		}
	}
	for i := range f.reader.coins {
		f.reader.coins[i].ExpiresAt = time.Now().Add(time.Hour)
	}
	batch := &mockDisputeRefresher{reader: f.reader, locks: d.Locks, commitmentTxid: strings.Repeat("c1", 32), leafTxid: strings.Repeat("e2", 32)}
	f.reader.filterPoints = true
	api := f.buyer.api
	api.Offchain = batch
	// Simulate restarting after the first follow-up notification and inside the renewal window.
	if _, err := f.db.Pool.Exec(t.Context(), `UPDATE arket_v1.trades SET details=jsonb_set(jsonb_set(details::jsonb,'{escrowExpiresAt}',to_jsonb($2::bigint)),'{followUpFlaggedAt}',to_jsonb($2::bigint))::text WHERE id=$1`, sent.Trade.Id, time.Now().Add(time.Hour).Unix()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); api.MonitorEscrow(ctx) }()
	deadline := time.Now().Add(75 * time.Second)
	for time.Now().Before(deadline) {
		current, _ := market.ReadDetails(f.current())
		if current.ReadinessProof != nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	cancel()
	<-done
	api.WaitDisputeRenewals()
	got := f.current()
	after, _ := market.ReadDetails(got)
	if batch.calls != 1 || after.ReadinessProof == nil || after.Payout != nil || got.State != "payment_sent" || after.Deadline != before.Deadline || after.Locks[0].Txid != batch.leafTxid {
		t.Fatalf("quiet renewal did not preserve payment state: calls %d, state %s, renewed %v", batch.calls, got.State, after.ReadinessProof != nil)
	}
	if !reflect.DeepEqual(before.PaymentReport, after.PaymentReport) || after.PaymentReport == nil {
		t.Fatal("renewal changed the signed payment report")
	}
	if pending {
		if retry := f.seller.call(t, "receipt", proposal, 200, nil); !slices.Equal(receipt, retry) {
			t.Fatal("renewal changed the original cancellation receipt")
		}
		if after.Cancellation != nil || after.CancellationState != "" || strings.Contains(*got.Details, proposal.Signature) {
			t.Fatal("renewal kept a cancellation signed for the spent inputs")
		}
	}
	if !market.CanRestorePayment(got, after) {
		t.Fatal("authenticated renewed escrow blocked a cooperative return")
	}
	forged := after
	forged.ReadinessProof = nil
	if market.CanRestorePayment(got, forged) {
		t.Fatal("missing renewal proof authorized a return")
	}
	var saved wire.Receipt
	f.seller.call(t, "command", tradeSigned(f.seller, got, "renew_escrow", market.TradePayload{Generation: after.Generation, Locks: after.Locks, Refresh: f.nextRefresh}), 200, &saved)
	next, _ := market.ReadDetails(saved.Trade)
	if _, ok := market.CurrentEscrowRenewal(next); !ok {
		t.Fatal("missing advance approval from returning seller")
	}
	if _, _, err := api.reviewEscrowFunding(t.Context(), saved.Trade, next); err != nil || batch.calls != 1 {
		t.Fatalf("advance approval started an early renewal: calls %d, err %v", batch.calls, err)
	}
}

func TestQuietRenewalMissingReceiptFencesReleaseAcrossRestart(t *testing.T) {
	f := fundedCancellation(t, "buyer", "matched")
	d, _ := market.ReadDetails(f.trade)
	var ready, sent wire.Receipt
	f.buyer.call(t, "command", tradeSigned(f.buyer, f.trade, "payout", market.TradePayload{Generation: d.Generation, Locks: d.Locks, Payout: &f.release, Refresh: f.refresh}), 200, &ready)
	f.buyer.call(t, "command", tradeSigned(f.buyer, ready.Trade, "paid", paymentApproval(t, ready.Trade)), 200, &sent)
	d, _ = market.ReadDetails(sent.Trade)
	for i := range f.reader.coins {
		f.reader.coins[i].ExpiresAt = time.Now().Add(time.Hour)
	}
	batch := &mockDisputeRefresher{reader: f.reader, locks: d.Locks, registrationLost: true}
	f.reader.filterPoints = true
	api := f.buyer.api
	api.Offchain = batch
	for i := 0; i < 2; i++ {
		restarted := &API{Store: f.db, Ark: api.Ark, TradeAuthority: f.authority, Offchain: batch}
		_, status, err := restarted.reviewEscrowFunding(t.Context(), sent.Trade, d)
		restarted.WaitDisputeRenewals()
		if err != nil || status == "" {
			t.Fatalf("missing registration outcome: %q %v", status, err)
		}
	}
	if batch.calls != 1 {
		t.Fatalf("submitted %d registrations", batch.calls)
	}
	f.seller.call(t, "command", tradeSigned(f.seller, sent.Trade, "release", releaseApproval(t, f.release)), 409, nil)
	if got := f.current(); got.State != "payment_sent" || got.Revision != sent.Trade.Revision {
		t.Fatal("release advanced an escrow with unknown registration")
	}

	// A new registration now costs money. Clear the stale reservation
	// without charging a fee or losing the existing free approval.
	saved := expireRenewalSession(t, f.db, sent.Trade, d, batch)
	batch.registrationLost, batch.minimumFee = false, 7
	for i := 0; i < 2; i++ {
		if _, status, err := api.reviewEscrowFunding(t.Context(), sent.Trade, d); err != nil || !strings.Contains(status, "7 sats") || batch.calls != 1 || batch.queueCancels != 1 {
			t.Fatalf("changed fee left an unsafe retry: status=%q err=%v calls=%d deleted=%d", status, err, batch.calls, batch.queueCancels)
		}
	}
	cleared, err := f.db.DisputeRefreshAttempt(t.Context(), sent.Trade, d)
	if err != nil || cleared == nil || !cleared.Stopped {
		t.Fatal("stale reservation still blocks fee review", err)
	}
	batch.minimumFee = 0
	batch.leafTxid, batch.commitmentTxid = strings.Repeat("e4", 32), strings.Repeat("e5", 32)
	updated, _, err := api.reviewEscrowFunding(t.Context(), sent.Trade, d)
	api.WaitDisputeRenewals()
	if err != nil || updated.Revision == sent.Trade.Revision || batch.calls != 2 || batch.queueCancels != 1 {
		t.Fatalf("failed to resume when free again: %v calls=%d deletes=%d", err, batch.calls, batch.queueCancels)
	}
	if _, err := f.db.SaveDisputeRefreshRegistration(t.Context(), sent.Trade, d, saved, "late-fee-reply"); err == nil {
		t.Fatal("late registration replaced the new receipt")
	}
}

// Exercise a release upgrade while an earlier key's queue registration
// has no receipt. Even a fresh 72-hour escrow must switch keys promptly.
func TestQuietRenewalInterruptedBySignerChange(t *testing.T) {
	ctx := t.Context()
	pins := deployment.RetiredSignerKeys()
	f := escrowFixture(t, "buyer", "payment_sent", "", false, true, pins[len(pins)-1], false)
	d, err := market.ReadDetails(f.trade)
	if err != nil || !d.NeedsSignerRotation() || f.refresh.NextSigner != "" || f.nextRefresh.NextSigner != deployment.Signer[2:] {
		t.Fatalf("invalid transition fixture: %v", err)
	}
	checkDue := func(want bool) {
		t.Helper()
		ids, err := f.db.DueEscrows(ctx, "", time.Now().Unix())
		if err != nil || slices.Contains(ids, f.trade.Id) != want {
			t.Fatalf("rotation due=%v, expected %v: %v", ids, want, err)
		}
	}
	checkDue(true)
	original, err := market.RenewedReleaseDigest(f.trade, d)
	if err != nil {
		t.Fatal(err)
	}
	for i := range f.reader.coins {
		f.reader.coins[i].ExpiresAt = time.Now().Add(72 * time.Hour)
	}
	api := f.buyer.api
	api.WalletNetwork.Signer = deployment.Signer
	// Before registration there is no SQL reservation to block an old
	// client. It must not be able to release to the obsolete scripts.
	f.seller.call(t, "command", tradeSigned(f.seller, f.trade, "release", releaseApproval(t, f.release)), 409, nil)
	if got := f.current(); got.State != "payment_sent" || got.Revision != f.trade.Revision {
		t.Fatal("released to the retired operator")
	}

	prior, key, err := f.authority.SignDisputeRefresh(ctx, f.trade, d, d.Locks, f.trade.Maker, *f.refresh)
	if err != nil {
		t.Fatal(err)
	}
	key.Zero()
	claimed, err := f.db.StartDisputeRefresh(ctx, f.trade, d, prior)
	if err != nil {
		t.Fatal(err)
	}
	expected, err := market.RenewalLocks(f.trade, d, deployment.Signer[2:])
	if err != nil {
		t.Fatal(err)
	}
	batch := &mockDisputeRefresher{reader: f.reader, locks: expected, queuedProof: prior.Proof,
		leafTxid: strings.Repeat("ec", 32), commitmentTxid: strings.Repeat("eb", 32)}
	f.reader.filterPoints = true
	api.Offchain = batch
	rotate := func() wire.SignedTradeCommand {
		return tradeSigned(f.seller, f.trade, "renew_escrow", market.TradePayload{Generation: d.Generation, Locks: d.Locks, Refresh: f.nextRefresh})
	}
	f.seller.call(t, "command", rotate(), 409, nil)
	if _, _, err := api.reviewEscrowFunding(ctx, f.trade, d); err != nil || batch.queueCancels != 0 || batch.calls != 0 {
		t.Fatal("attempt still in flight", err)
	}
	expireRenewalSession(t, f.db, f.trade, d, batch)
	if _, status, err := api.reviewEscrowFunding(ctx, f.trade, d); err != nil || status != signerRenewalNeeded || batch.queueCancels != 1 || batch.calls != 0 {
		t.Fatalf("retiring old registration: %q %v cancellations=%d", status, err, batch.queueCancels)
	}
	if _, err := f.db.SaveDisputeRefreshRegistration(ctx, f.trade, d, claimed, "late-registration"); err == nil {
		t.Fatal("retired registration resumed")
	}
	var next wire.Receipt
	f.seller.call(t, "command", rotate(), 200, &next)
	step, _ := market.ReadDetails(next.Trade)
	updated, _, err := api.reviewEscrowFunding(ctx, next.Trade, step)
	api.WaitDisputeRenewals()
	if err != nil {
		t.Fatal(err)
	}
	after, err := market.ReadDetails(updated)
	if err != nil || batch.calls != 1 || after.EscrowSigner() != deployment.Signer[2:] || after.Operator != d.Operator || after.NeedsSignerRotation() || after.ReadinessProof == nil {
		t.Fatalf("replacement not observed: %v calls=%d signer=%s", err, batch.calls, after.EscrowSigner())
	}
	checkDue(false)
	if digest, err := market.RenewedReleaseDigest(updated, after); err != nil || digest != original || after.PaymentReadyAt != d.PaymentReadyAt || after.Deadline != d.Deadline {
		t.Fatal("provider change altered the buyer's payment agreement", err)
	}
}

// A long outage can outlive the participant's queue permission. A fresh
// approval from the other participant can recover the same two inputs, but
// cannot erase a batch once signature shares might have left the coordinator.
func TestQuietRenewalExpiredQueue(t *testing.T) {
	for _, shares := range []bool{false, true} {
		name := "lost-registration"
		if shares {
			name = "after-signing"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			ctx := t.Context()
			f := escrowFixture(t, "buyer", "payment_sent", "", false, true, "", true)
			d, err := market.ReadDetails(f.trade)
			if err != nil || f.refresh.Queue.ExpiresAt >= time.Now().Unix() || f.nextRefresh.Queue.Expiring(time.Now().Unix()) {
				t.Fatal("expected a genuine expired approval and a new one", err)
			}
			for i := range f.reader.coins {
				f.reader.coins[i].ExpiresAt = time.Now().Add(time.Hour)
			}
			old, key, err := f.authority.SignDisputeRefresh(ctx, f.trade, d, d.Locks, f.trade.Maker, *f.refresh)
			if err != nil {
				t.Fatal(err)
			}
			key.Zero()
			claimed, err := f.db.StartDisputeRefresh(ctx, f.trade, d, old)
			if err != nil {
				t.Fatal(err)
			}
			batch := &mockDisputeRefresher{reader: f.reader, locks: d.Locks, queuedProof: old.Proof, leafTxid: strings.Repeat("ea", 32), commitmentTxid: strings.Repeat("ed", 32)}
			f.reader.filterPoints = true
			api := f.buyer.api
			api.Offchain = batch
			stale := tradeSigned(f.buyer, f.trade, "renew_escrow", market.TradePayload{Generation: d.Generation, Locks: d.Locks, Refresh: f.refresh})
			var refusal wire.Failure
			refused := f.buyer.call(t, "command", stale, 409, &refusal)
			if refusal.Code != "renewal_expired" || string(f.buyer.call(t, "receipt", stale, 409, nil)) != string(refused) {
				t.Fatal("could not retire the undelivered approval", refusal.Code)
			}
			grant := func() wire.SignedTradeCommand {
				return tradeSigned(f.seller, f.trade, "renew_escrow", market.TradePayload{Generation: d.Generation, Locks: d.Locks, Refresh: f.nextRefresh})
			}
			f.seller.call(t, "command", grant(), 409, nil)
			if shares {
				registered, err := f.db.SaveDisputeRefreshRegistration(ctx, f.trade, d, claimed, "prior")
				if err != nil {
					t.Fatal(err)
				}
				bound, err := f.db.BindDisputeRefreshBatch(ctx, f.trade, d, registered, batch.commitmentTxid, batch.leafTxid)
				if err != nil {
					t.Fatal(err)
				}
				if err = f.db.ReleaseRefreshSignatures(ctx, f.trade, d, bound); err != nil {
					t.Fatal(err)
				}
			}
			saved := expireRenewalSession(t, f.db, f.trade, d, batch)
			if saved.CanRecover(time.Now().Unix()) {
				t.Fatal("replayed expired authority")
			}
			if _, _, err := api.reviewEscrowFunding(ctx, f.trade, d); err != nil || batch.queueReads != 0 || batch.calls != 0 {
				t.Fatal("expired proof submitted", err)
			}
			if shares {
				f.seller.call(t, "command", grant(), 409, nil)
				if batch.queueReads != 0 || batch.calls != 0 || f.current().Revision != f.trade.Revision {
					t.Fatal("replaced a signed batch")
				}
				return
			}
			batch.conflict = true
			f.seller.call(t, "command", grant(), 409, nil)
			if batch.queueCancels != 0 {
				t.Fatal("cancelled a different queued request")
			}
			batch.conflict = false
			var accepted wire.Receipt
			f.seller.call(t, "command", grant(), 200, &accepted)
			if batch.queueCancels != 1 || batch.queuedProof != "" {
				t.Fatal("matching stale registration was not cleared")
			}
			if _, err := f.db.SaveDisputeRefreshRegistration(ctx, f.trade, d, claimed, "late"); err == nil {
				t.Fatal("old worker resumed")
			}
			step, err := market.ReadDetails(accepted.Trade)
			if err != nil || step.Renewal == nil || step.Renewal.Command.Actor != f.seller.actor {
				t.Fatal("fresh approval missing", err)
			}
			updated, _, err := api.reviewEscrowFunding(ctx, accepted.Trade, step)
			api.WaitDisputeRenewals()
			if err != nil {
				t.Fatal(err)
			}
			after, err := market.ReadDetails(updated)
			if err != nil || batch.calls != 1 || after.ReadinessProof == nil || after.PaymentReadyAt != d.PaymentReadyAt || after.Deadline != d.Deadline || after.PaymentReport == nil {
				t.Fatalf("fresh renewal lost the payment or clock: %v calls=%d", err, batch.calls)
			}
		})
	}
}
