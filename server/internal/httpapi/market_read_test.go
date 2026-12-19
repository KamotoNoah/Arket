package httpapi

import (
	"context"
	"errors"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
)

func TestHubCoalescesPrivateAndPublicChanges(t *testing.T) {
	var hub Hub
	changes, stop := hub.subscribe()
	defer stop()
	hub.wake("buyer", "seller")
	hub.wake("other", "buyer")
	if actors := <-changes; !slices.Equal(actors, []string{"buyer", "other", "seller"}) {
		t.Fatalf("private audience: %v", actors)
	}
	hub.wake("seller")
	hub.wake()
	hub.wake("buyer")
	if actors := <-changes; len(actors) != 0 {
		t.Fatalf("public change narrowed: %v", actors)
	}
}

func TestRolloverWakesOnlyTheAudienceOfItsChanges(t *testing.T) {
	db, server := setup(t)
	maker, stranger := newBrowser(t, server), newBrowser(t, server)
	ctx := t.Context()
	listener, err := db.Pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Release()
	if _, err := listener.Exec(ctx, `LISTEN arket_v1_events`); err != nil {
		t.Fatal(err)
	}
	book, err := db.Snapshot(ctx, nil, true, "", false, "")
	if err != nil || len(book.Trades) != 2 {
		t.Fatal("missing fixture offers", err)
	}
	now := time.Now().Unix()
	for i, want := range []struct {
		state, wake string
		expiry      int64
		public      int
	}{
		{"paused", maker.actor, now + 60, 0},
		{"listed", "", now + 30*86400, 1},
	} {
		draft := book.Trades[i]
		draft.State, draft.Maker = "draft", maker.actor
		d := market.TradeDetails{Arbiter: "arbiter", PublicDuration: 3600, LatestMatchAt: now + 7200,
			DirectFunding: wire.DirectFundingTerms{FundingWindow: market.DefaultFundingWindow},
			Reserve:       market.EscrowReserve, PaymentMethod: "wise",
			PaymentOptions: []market.PaymentOption{{Method: "wise", Class: market.SpeedInstant, Seconds: market.MinWindow}},
			Rollover:       &market.MakerPenalty{Operation: "rollover"}}
		market.PutDetails(&draft, d)
		if _, err := db.Pool.Exec(ctx, `UPDATE arket_v1.trades SET state='draft',maker=$2,details=$3 WHERE id=$1`,
			draft.Id, maker.actor, draft.Details); err != nil {
			t.Fatal(err)
		}
		after, err := db.Cursor(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for range 2 {
			if err := db.FinishRollover(ctx, draft, d, market.Lock{Role: "maker_bond"}, want.expiry); err != nil {
				t.Fatal(err)
			}
		}
		wait, cancel := context.WithTimeout(ctx, 3*time.Second)
		hint, err := listener.Conn().WaitForNotification(wait)
		cancel()
		if err != nil || hint.Payload != want.wake {
			t.Fatalf("%s renewal woke the wrong audience: %+v, %v", want.state, hint, err)
		}
		through, err := db.Cursor(ctx)
		if err != nil {
			t.Fatal(err)
		}
		publicPage, err := db.Events(ctx, tokenHash(stranger.token+stranger.channel.Hex()), after, through)
		public := publicPage.Events
		if err != nil || len(public) != want.public {
			t.Fatalf("%s renewal produced %d public changes: %v", want.state, len(public), err)
		}
		ownPage, err := db.Events(ctx, tokenHash(maker.token+maker.channel.Hex()), after, through)
		own := ownPage.Events
		if err != nil || len(own) != 1+len(public) || own[0].Change.Kind != wire.TradeChanged ||
			own[0].Change.Update == nil || own[0].Change.Update.Source != "platform" || own[0].Change.Update.State != want.state || own[0].Change.Update.Action != "publish" {
			t.Fatalf("missing or duplicated private renewal change: %+v, %v", own, err)
		}
		if len(public) == 1 {
			change := public[0].Change
			if public[0].Seq != own[1].Seq || change.Kind != wire.ListingChanged || change.Update != nil ||
				change.Listing == nil || change.Listing.Details != nil || change.Listing.Id != draft.Id {
				t.Fatalf("expected only the public listing summary: %+v", change)
			}
		}
	}
}

func TestFollowUpsCannotAdvanceCursorPastUncommittedRemoval(t *testing.T) {
	db, server := setup(t)
	viewer := newBrowser(t, server)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	book, err := db.Snapshot(ctx, nil, true, "", false, "")
	if err != nil || len(book.Trades) == 0 {
		t.Fatal("missing fixture offer", err)
	}
	_, err = db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades
		(id,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details)
		SELECT 'due-'||i,'funded','seller',$1,'taker',100000,'USD',10000,$2,true,
		       '{"followUpAt":1,"arbiter":"arbiter"}' FROM generate_series(1,101) i`, viewer.actor, market.PolicyID)
	if err != nil {
		t.Fatal(err)
	}
	// Stop the withdrawal at commit, after its sequences have been allocated.
	// The follow-ups affect unrelated trades and must wait for that commit.
	if _, err = db.Pool.Exec(ctx, `
		CREATE FUNCTION hold_removal() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN PERFORM pg_advisory_xact_lock(7171); RETURN NEW; END $$;
		CREATE CONSTRAINT TRIGGER hold_removal AFTER INSERT ON arket_v1.events
		DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind='listing_changed')
		EXECUTE FUNCTION hold_removal()`); err != nil {
		t.Fatal(err)
	}
	gate, err := db.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer gate.Rollback(ctx)
	if _, err = gate.Exec(ctx, `SELECT pg_advisory_xact_lock(7171)`); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 2)
	waitForWriters := func(n int) {
		t.Helper()
		for {
			var blocked int
			if err := db.Pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
				WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0`).Scan(&blocked); err != nil {
				t.Fatal(err)
			}
			if blocked == n {
				return
			}
			select {
			case err := <-done:
				t.Fatalf("writer finished before the earlier commit: %v", err)
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	go func() {
		ok, err := db.ReserveExpiredReturn(ctx, book.Trades[0], market.TradeDetails{Arbiter: "arbiter"}, &market.MakerPenalty{Operation: "expiry"})
		if !ok && err == nil {
			err = errors.New("expired return was not reserved")
		}
		done <- err
	}()
	waitForWriters(1)
	go func() { done <- db.FlagEscrowFollowUps(ctx, 1) }()
	waitForWriters(2)
	if cursor, err := db.Cursor(ctx); err != nil || cursor != 0 {
		t.Fatal("cursor advanced before commit", cursor, err)
	}
	if err := gate.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	// The first batch takes 100. The next takes the remaining trade once.
	for range 2 {
		if err := db.FlagEscrowFollowUps(ctx, 1); err != nil {
			t.Fatal(err)
		}
	}
	type page struct {
		Events []store.Event
		Cursor string
	}
	var first, rest page
	viewer.call(t, "changes", map[string]string{"after": "0"}, 200, &first)
	if len(first.Events) != 100 || first.Events[0].Change.Kind != wire.ListingRemoved ||
		first.Events[0].Change.TradeId != book.Trades[0].Id {
		t.Fatal("follow-up overtook the removal")
	}
	viewer.call(t, "changes", map[string]string{"after": first.Cursor}, 200, &rest)
	if len(rest.Events) != 2 {
		t.Fatalf("expected two remaining follow-ups, got %d", len(rest.Events))
	}
	seen := map[string]bool{}
	for _, event := range append(first.Events[1:], rest.Events...) {
		c := event.Change
		if c.Kind != wire.ChatChanged || c.Update == nil || c.Update.Action != "escrow_follow_up" || seen[c.TradeId] {
			t.Fatalf("unexpected or duplicate follow-up: %+v", c)
		}
		seen[c.TradeId] = true
	}
}

func TestActiveSnapshotsPageByBytes(t *testing.T) {
	db, _ := setup(t)
	ctx := context.Background()
	const actor = "active-page-test"
	_, err := db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades
    (id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details)
    SELECT 'large-page-'||i,'disputed','buyer',$1,100000,'USD',10000,$2,true,
      json_build_object('evidence',repeat('a',1500000))::text FROM generate_series(1,5) i`, actor, market.PolicyID)
	if err != nil {
		t.Fatal(err)
	}
	after := ""
	count := 0
	for {
		page, err := db.Snapshot(ctx, []string{actor}, false, after, false, "")
		if err != nil {
			t.Fatal(err)
		}
		if len(page.Trades) == 0 || len(page.Trades) > 2 {
			t.Fatalf("unbounded or empty page: %d", len(page.Trades))
		}
		for _, trade := range page.Trades {
			if trade.Id <= after || trade.Details == nil {
				t.Fatal("lost detail or duplicate trade")
			}
			after = trade.Id
			count++
		}
		if page.Next == nil {
			break
		}
		if *page.Next != after {
			t.Fatal("wrong continuation")
		}
	}
	if count != 5 {
		t.Fatalf("read %d trades", count)
	}
}

func TestReadinessNeedsRecentRelayEchoAndDatabase(t *testing.T) {
	db, _ := setup(t)
	a := API{Store: db}
	request := httptest.NewRequest("GET", "/readyz", nil)
	status := func() int { w := httptest.NewRecorder(); a.ready(w, request); return w.Code }
	if status() != 503 {
		t.Fatal("ready without a channel")
	}
	a.Service = &ServiceChannel{}
	a.Service.readiness.lastEcho.Store(time.Now().Add(-time.Minute).Unix())
	if status() != 503 {
		t.Fatal("stale relay echo accepted")
	}
	a.Service.readiness.lastEcho.Store(time.Now().Unix())
	if status() != 200 {
		t.Fatal("healthy dependencies refused")
	}
	db.Pool.Close()
	if status() != 503 {
		t.Fatal("ready after losing database")
	}
}
