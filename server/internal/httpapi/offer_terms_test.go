package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/jackc/pgx/v5"
)

// Run the automatic expiry monitor before the wallet exercises the original
// batch withdrawal, including a restart after a lost registration reply.
func checkExpiredReturnRecovery(t *testing.T, api *API, listed wire.Trade, reader *tradeIndexer) wire.Trade {
	t.Helper()
	ctx := t.Context()
	terms, err := market.ReadDetails(listed)
	if err != nil {
		t.Fatal(err)
	}
	transport := &pendingExecutionTransport{}
	api.Offchain = transport
	api.FixtureOnlyClockOffset = terms.LatestMatchAt + terms.DirectFunding.FundingWindow + 1 - time.Now().Unix()
	defer func() { api.FixtureOnlyClockOffset, api.Offchain = 0, nil }()
	advance := func() error { return api.advanceMakerPenalty(ctx, listed.Id) }
	check := func(state wire.TradeState) wire.Trade {
		t.Helper()
		trade, err := api.Store.PublicTrade(ctx, listed.Id)
		if err != nil || trade.State != state || trade.Taker != nil {
			t.Fatalf("expected unmatched %s, got %s: %v", state, trade.State, err)
		}
		d, err := market.ReadDetails(trade)
		if err != nil || !slices.Equal(terms.Locks, d.Locks) {
			t.Fatal("expiry changed original deposit", err)
		}
		if state == "withdrawing" {
			if d.ExpiryReturn == nil || d.ExpiryReturn.Operation != transport.operation || d.ExpiryReturn.Proof != transport.proof || d.ExpiryReturn.FinalCheckpoint != "" {
				t.Fatal("lost the pending transaction")
			}
		} else if d.ExpiryReturn != nil || d.Outcome != "" {
			t.Fatal("the maker's withdrawal is still reserved")
		}
		return trade
	}
	live := reader.coins[0]
	for _, expiry := range []time.Time{{}, time.Unix(0, 0), time.Now().Add(15 * time.Second), time.Now().Add(-time.Hour), live.ExpiresAt} {
		reader.coins[0].Swept = expiry.Equal(live.ExpiresAt)
		reader.coins[0].ExpiresAt = expiry
		if err := advance(); err != nil || check("listed").Revision != listed.Revision || transport.submits != 0 {
			t.Fatal("reserved an unavailable automatic return", err)
		}
	}
	reader.coins[0] = live
	transport.fail = true
	if err := advance(); err == nil || transport.submits != 1 {
		t.Fatal("expected a lost reply for an eligible return", err)
	}
	reserved := check("withdrawing")
	transport.fail = false
	reader.coins[0].ExpiresAt = time.Now().Add(-time.Hour)
	for _, reason := range []string{"clock", "spent", "lookup", "pending"} {
		reader.coins[0].Swept = reason != "clock"
		reader.coins[0].Spent = reason == "spent"
		if reason == "lookup" {
			transport.err = errors.New("operator offline")
		}
		if reason == "pending" {
			transport.final = "unverified pending transaction"
		}
		if err := advance(); err == nil || check("withdrawing").Revision != reserved.Revision || transport.submits != 1 {
			t.Fatalf("changed or retried the return on %s: %v", reason, err)
		}
		transport.err, transport.final = nil, ""
	}
	if err := advance(); err != nil || transport.submits != 1 || transport.finalizes != 0 {
		t.Fatal("did not restore the maker's batch withdrawal", err)
	}
	paused := check("paused")
	if err := advance(); err != nil || check("paused").Revision != paused.Revision {
		t.Fatal("monitor reserved swept bond again", err)
	}
	return paused
}

func freshMakerKey(t *testing.T) string {
	t.Helper()
	key, err := btcec.NewPrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(schnorr.SerializePubKey(key.PubKey()))
}

func TestOfferDraftDeletionExpiryAndReservations(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		t.Run(role, func(t *testing.T) {
			t.Parallel()
			api, maker, other, listed, _, _ := listedOffer(t, role)
			d, _ := market.ReadDetails(listed)
			// A new persona cannot claim an existing publication or a service key.
			for _, tc := range []struct {
				key, code string
				status    int
			}{
				{d.Maker.Key, "trade_exists", 409},
				{strings.ToUpper(d.Maker.Key), "trade_exists", 409},
				{strings.ToUpper(d.Operator), "trade_keys", 400},
				{strings.ToUpper(d.Arbiter), "trade_keys", 400},
			} {
				person := d.Maker
				person.Key, person.Actor = tc.key, other.actor
				duplicate := wire.Trade{Id: "10000000-0000-4000-8000-" + randomToken()[:12], Revision: "0"}
				payload := market.TradePayload{MakerRole: role, Minimum: "100000", Principal: "100000", Fiat: "10000", Generation: d.Generation, Person: &person, LatestMatchAt: d.LatestMatchAt}
				var failure wire.Failure
				other.call(t, "command", tradeSigned(other, duplicate, "draft", payload), tc.status, &failure)
				if failure.Code != tc.code {
					t.Fatalf("publication key: got %s, want %s", failure.Code, tc.code)
				}
				if _, err := api.Store.PublicTrade(t.Context(), duplicate.Id); !errors.Is(err, pgx.ErrNoRows) {
					t.Fatal("refused draft did not roll back", err)
				}
			}
			create := func() wire.Trade {
				id := make([]byte, 16)
				rand.Read(id)
				name := hex.EncodeToString(id)
				name = name[:8] + "-" + name[8:12] + "-4" + name[13:16] + "-8" + name[17:20] + "-" + name[20:]
				var receipt wire.Receipt
				person := d.Maker
				person.Key = freshMakerKey(t)
				maker.call(t, "command", tradeSigned(maker, wire.Trade{Id: name, Revision: "0"}, "draft", market.TradePayload{MakerRole: role, Minimum: "100000", Principal: "100000", Fiat: "10000", Generation: d.Generation, Person: &person, PaymentOptions: fixturePaymentOptions("ach", "wise"), PublicDuration: 3 * 3600}), 200, &receipt)
				terms, _ := market.ReadDetails(receipt.Trade)
				if terms.Maker.BitcoinAddress == "" || terms.Maker.BitcoinAddress != d.Maker.BitcoinAddress {
					t.Fatal("draft dropped the signed Bitcoin address")
				}
				if terms.DraftExpiresAt < time.Now().Unix()+1790 || !slices.Equal(terms.PaymentOptions, fixturePaymentOptions("ach", "wise")) || terms.PublicDuration != 3*3600 {
					t.Fatal("draft lost its canonical terms")
				}
				return receipt.Trade
			}
			ctx := context.Background()
			draft := create()
			other.call(t, "command", tradeSigned(other, draft, "discard", offerGeneration(draft)), 403, nil)
			deletion := tradeSigned(maker, draft, "discard", offerGeneration(draft))
			var discarded wire.Receipt
			first := maker.call(t, "command", deletion, 200, &discarded)
			if again := maker.call(t, "command", deletion, 200, nil); string(first) != string(again) {
				t.Fatal("deleted draft retry changed receipt")
			}
			current, _ := api.Store.PublicTrade(ctx, draft.Id)
			terms, _ := market.ReadDetails(current)
			if terms.DiscardedAt == 0 {
				t.Fatal("deletion missing")
			}
			expired := create()
			terms, _ = market.ReadDetails(expired)
			terms.DraftExpiresAt = time.Now().Unix() - 1
			market.PutDetails(&expired, terms)
			api.Store.Pool.Exec(ctx, `UPDATE arket_v1.trades SET details=$2 WHERE id=$1`, expired.Id, expired.Details)
			for _, action := range []wire.TradeCommandAction{"funding", "publish"} {
				var refusal wire.Failure
				payload := market.TradePayload{Locks: d.Locks}
				if action == "funding" {
					payload.Operation = d.Locks[0].Txid
				}
				maker.call(t, "command", tradeSigned(maker, expired, action, payload), 409, &refusal)
				if refusal.Code != "draft_expired" {
					t.Fatalf("expired draft %s: %s", action, refusal.Code)
				}
			}
			page, err := api.Store.Snapshot(ctx, []string{maker.actor}, false, "", false, "")
			if err != nil {
				t.Fatal(err)
			}
			for _, row := range page.Trades {
				if row.Id == draft.Id || row.Id == expired.Id {
					t.Fatal("inactive draft remained in offers")
				}
			}
			// A reservation survives elapsed draft lifetime and cannot be deleted.
			terms.Funding = map[string]market.Funding{maker.actor: {Operation: d.Locks[0].Txid, Locks: d.Locks}}
			market.PutDetails(&expired, terms)
			api.Store.Pool.Exec(ctx, `UPDATE arket_v1.trades SET details=$2 WHERE id=$1`, expired.Id, expired.Details)
			maker.call(t, "command", tradeSigned(maker, expired, "discard", offerGeneration(expired)), 409, nil)
			page, err = api.Store.Snapshot(ctx, []string{maker.actor}, false, "", false, "")
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for _, row := range page.Trades {
				found = found || row.Id == expired.Id
			}
			if !found {
				t.Fatal("reserved draft disappeared")
			}
			// A deletion prepared before reservation must also lose at the SQL lock.
			clean := create()
			next := clean
			v, _ := market.ReadDetails(clean)
			v.DiscardedAt = time.Now().Unix()
			market.PutDetails(&next, v)
			v.DiscardedAt = 0
			v.Funding = terms.Funding
			market.PutDetails(&clean, v)
			api.Store.Pool.Exec(ctx, `UPDATE arket_v1.trades SET details=$2 WHERE id=$1`, clean.Id, clean.Details)
			result, err := api.Store.ApplyTrade(ctx, tradeSigned(maker, clean, "discard", offerGeneration(clean)).Command, next, nil, time.Time{}, nil)
			if err != nil || result.Status != 409 {
				t.Fatal("reservation lost to stale deletion", result.Status, err)
			}
		})
	}
}

func TestPublicTimerAdmissionAndExactWithdrawal(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		t.Run(role, func(t *testing.T) {
			t.Parallel()
			api, maker, _, listed, payout, _ := listedOffer(t, role)
			ctx := context.Background()
			d, _ := market.ReadDetails(listed)
			if d.PublicUntil < time.Now().Unix()+86390 {
				t.Fatal("public clock did not start at publication")
			}
			var paused wire.Receipt
			maker.call(t, "command", tradeSigned(maker, listed, "pause", offerGeneration(listed)), 200, &paused)
			d, _ = market.ReadDetails(paused.Trade)
			until := d.PublicUntil
			d.PublicUntil = time.Now().Unix() - 1
			market.PutDetails(&paused.Trade, d)
			api.Store.Pool.Exec(ctx, `UPDATE arket_v1.trades SET details=$2 WHERE id=$1`, listed.Id, paused.Trade.Details)
			resume := tradeSigned(maker, paused.Trade, "resume", offerGeneration(paused.Trade))
			maker.call(t, "command", resume, 409, nil)
			// An earlier resume proposal also has to qualify under the row lock.
			open := paused.Trade
			open.State = "listed"
			result, err := api.Store.ApplyTrade(ctx, resume.Command, open, nil, time.Time{}, nil)
			var refusal wire.Failure
			if err != nil || result.Status != 409 || json.Unmarshal(result.Body, &refusal) != nil || refusal.Code != "offer_expired" {
				t.Fatal("expired row resumed", result.Status, refusal.Code, err)
			}
			api.Store.Pool.Exec(ctx, `UPDATE arket_v1.trades SET state='listed' WHERE id=$1`, listed.Id)
			if _, err := api.Store.Listing(ctx, listed.Id); err == nil {
				t.Fatal("expired public detail remains visible")
			}
			page, err := api.Store.Snapshot(ctx, nil, true, "", false, "")
			if err != nil {
				t.Fatal(err)
			}
			for _, row := range page.Trades {
				if row.Id == listed.Id {
					t.Fatal("expired row in market")
				}
			}
			// Expiry changes admission only. Original signed withdrawal and its exact retry work.
			api.Store.Pool.Exec(ctx, `UPDATE arket_v1.trades SET state='paused' WHERE id=$1`, listed.Id)
			cmd := tradeSigned(maker, paused.Trade, "withdraw", market.TradePayload{Payout: &payout})
			var receipt wire.Receipt
			first := maker.call(t, "command", cmd, 200, &receipt)
			again := maker.call(t, "command", cmd, 200, nil)
			if string(first) != string(again) || receipt.Trade.State != "withdrawing" {
				t.Fatal("expiry broke exact withdrawal")
			}
			if until == d.PublicUntil {
				t.Fatal("test did not expire the clock")
			}
		})
	}
}

func TestOfferedMethodAndPublicDurationBounds(t *testing.T) {
	api, maker, _, listed, _, _ := listedOffer(t, "buyer")
	d, _ := market.ReadDetails(listed)
	var original map[string]any
	if err := json.Unmarshal([]byte(d.MakerConsent.Command.Payload), &original); err != nil {
		t.Fatal(err)
	}
	missingAddress := d.Maker
	missingAddress.BitcoinAddress = ""
	patches := []map[string]any{
		{"person": missingAddress},
		{"reserve": nil}, {"reserve": 0}, {"reserve": market.EscrowReserve + 3600},
		{"paymentOptions": []market.PaymentOption{}}, {"paymentOptions": fixturePaymentOptions("ach", "ach")},
		{"paymentOptions": fixturePaymentOptions("bank")}, {"paymentOptions": fixturePaymentOptions("wise"), "paymentMethod": "ach"},
		{"paymentOptions": fixturePaymentOptions("ach", "wise", "paypal", "cashapp", "revolut")},
		{"paymentOptions": []market.PaymentOption{{Method: "cash", Class: market.SpeedSlow, Seconds: 72 * 3600}}},
		{"paymentOptions": []market.PaymentOption{
			{Method: "ach", Class: market.SpeedStandard, Seconds: 86400},
			{Method: "wise", Class: market.SpeedInstant, Seconds: 48 * 3600},
		}},
		{"publicDuration": 599}, {"publicDuration": 86460}, {"publicDuration": 601},
	}
	for _, patch := range patches {
		payload := map[string]any{}
		for k, v := range original {
			payload[k] = v
		}
		for k, v := range patch {
			payload[k] = v
		}
		// Terms are rejected before any insertion or financial observation.
		id := make([]byte, 16)
		rand.Read(id)
		name := hex.EncodeToString(id)
		name = name[:8] + "-" + name[8:12] + "-4" + name[13:16] + "-8" + name[17:20] + "-" + name[20:]
		maker.call(t, "command", tradeSigned(maker, wire.Trade{Id: name, Revision: "0"}, "draft", payload), 400, nil)
		if _, err := api.Store.PublicTrade(context.Background(), name); err == nil {
			t.Fatal("invalid draft persisted")
		}
	}
}

func TestPublicationCoverageBoundary(t *testing.T) {
	const now int64 = 1800000000
	d := market.TradeDetails{Reserve: market.EscrowReserve, PublicDuration: 3600, PaymentMethod: "wise",
		PaymentOptions: []market.PaymentOption{{Method: "wise", Class: market.SpeedInstant, Seconds: 14400}},
		LatestMatchAt:  now + 5400, DirectFunding: wire.DirectFundingTerms{FundingWindow: market.DefaultFundingWindow}}
	deadline := now + d.PublicDuration
	expires := deadline + market.OfferCoverageWindow(d) + market.DefaultFundingWindow
	for _, tc := range []struct{ now, expiry, want int64 }{
		{now, expires, deadline}, {now, expires - 1, 0}, {now + 1, expires, 0}, {now, 0, 0},
	} {
		if got := market.PublicationDeadline(d, tc.now, tc.expiry); got != tc.want {
			t.Fatalf("deadline %d, want %d", got, tc.want)
		}
	}
	d.PublicUntil = deadline
	if market.OfferExpired(d, deadline-1) || !market.OfferExpired(d, deadline) {
		t.Fatal("incorrect final minute or deadline admission")
	}
}

func TestMatchDuringFinalPublicMinute(t *testing.T) {
	api, _, taker, listed, _, reader := listedOffer(t, "seller")
	payload := taker.fundFixtureTake(t, listed, reader, listed.FiatMinor, nil)
	d, _ := market.ReadDetails(listed)
	d.PublicUntil = time.Now().Unix() + 50
	settleDetails(t, api.Store, listed.Id, &d)
	cmd := taker.prepareFixtureTake(t, listed, payload)
	var receipt wire.Receipt
	first := taker.call(t, "command", cmd, 200, &receipt)
	again := taker.call(t, "command", cmd, 200, nil)
	if receipt.Trade.State != "matched" || string(first) != string(again) {
		t.Fatal("last-minute match did not retain its exact receipt")
	}
}

func TestFundedTakeExpiryDuringStandingWait(t *testing.T) {
	for _, cutoff := range []string{"public timer", "rate"} {
		t.Run(cutoff, func(t *testing.T) {
			t.Parallel()
			api, _, taker, listed, _, reader := listedOffer(t, "seller")
			payload := taker.fundFixtureTake(t, listed, reader, listed.FiatMinor, nil)
			terms, err := market.ReadDetails(listed)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			expires := time.Now().Add(3 * time.Second).Truncate(time.Second)
			if cutoff == "public timer" {
				terms.PublicUntil = expires.Unix()
				settleDetails(t, api.Store, listed.Id, &terms)
			} else {
				rate := *payload.Rate
				rate.AsOf = expires.Add(-market.RateQuoteLifetime).UTC().Format(time.RFC3339Nano)
				rate, err = api.TradeAuthority.SignRate(ctx, rate)
				if err != nil {
					t.Fatal(err)
				}
				payload.Rate = &rate
			}
			signed := taker.prepareFixtureTake(t, listed, payload)
			gate, err := api.Store.Pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer gate.Rollback(ctx)
			if _, err = gate.Exec(ctx, `SELECT 1 FROM arket_v1.standing_windows WHERE window_key=$1 FOR UPDATE`, taker.standingWindowKey()); err != nil {
				t.Fatal(err)
			}

			// Prove the funded command reached the standing lock while eligible.
			done := make(chan wire.ServiceResponse, 1)
			go func() { done <- taker.invoke("command", signed) }()
			for {
				var blocked bool
				err := api.Store.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity
					WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)))`, gate.Conn().PgConn().PID()).Scan(&blocked)
				if err != nil || !time.Now().Before(expires) {
					t.Fatal("match did not reach standing before expiry", err)
				}
				if blocked {
					break
				}
				select {
				case reply := <-done:
					t.Fatal("command skipped the standing lock", reply.Status)
				case <-time.After(10 * time.Millisecond):
				}
			}
			<-time.After(time.Until(expires))
			if err := gate.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			reply := <-done
			var refusal wire.Failure
			if reply.Status != 409 || json.Unmarshal([]byte(reply.Payload), &refusal) != nil || refusal.Code != "take_expired" {
				t.Fatalf("late match returned %d %s", reply.Status, refusal.Code)
			}
			current, err := api.Store.PublicTrade(ctx, listed.Id)
			if err != nil || current.Taker != nil || current.State != "listed" || current.Revision != listed.Revision {
				t.Fatal("refusal changed the offer", err)
			}
			taker.call(t, "receipt", signed, 404, nil)
			// A leaked winner fence would block this full, repeatable return.
			assertTakeReturn(t, taker, signed, payload, terms.Operator)
			taker.call(t, "command", signed, 409, nil)
			var status wire.TakeStatus
			taker.call(t, "take", takeStatusRequest(signed), 200, &status)
			if status.State != "return_authorized" || status.Receipt != nil {
				t.Fatalf("unexpected decision after the return: %s", status.State)
			}
		})
	}
}
