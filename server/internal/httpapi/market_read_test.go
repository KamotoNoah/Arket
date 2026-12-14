package httpapi

import (
	"context"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"arket/server/internal/market"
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
