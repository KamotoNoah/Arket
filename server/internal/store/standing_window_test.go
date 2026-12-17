package store

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

func standingTestStore(t *testing.T) *Store {
	t.Helper()
	dsn := os.Getenv("ARKET_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	s, err := Open(t.Context(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Pool.Close)
	if err := s.InitializeSchema(t.Context()); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestStandingWindowAccounting(t *testing.T) {
	s := standingTestStore(t)
	ctx := t.Context()
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	refused := func(err error) {
		t.Helper()
		if !errors.Is(err, errStandingWindow) {
			t.Fatalf("wanted standing refusal, got %v", err)
		}
	}
	const actor = "fixture-persona"
	key := strings.Repeat("a", 64)
	for _, trade := range []string{"standing-test-a", "standing-test-b", "standing-test-c"} {
		_, err := tx.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture) VALUES ($1,'draft','buyer',$2,15000,'EUR',1000,$3,true)`, trade, actor, market.PolicyID)
		must(err)
	}
	must(openStandingWindow(ctx, tx, key, 4))
	refused(openStandingWindow(ctx, tx, key, 0))
	admit := func(trade string, want int) {
		t.Helper()
		got, err := admitStandingWindowTrade(ctx, tx, key, trade, actor, "fixture-operation", "fixture-writer")
		must(err)
		if got != want {
			t.Fatalf("admit %s: standing %d, want %d", trade, got, want)
		}
	}
	admit("standing-test-a", 4)
	admit("standing-test-b", 4)
	admit("standing-test-b", 4) // repeated admission cannot add another obligation
	refused(closeStandingWindow(ctx, tx, key, 4))
	must(finishStandingWindowTrade(ctx, tx, key, "standing-test-a", actor, standingForfeit))
	admit("standing-test-c", 0)
	completed := wire.Trade{Id: "standing-test-b", Maker: actor, State: "completed"}
	market.PutDetails(&completed, market.TradeDetails{})
	must(applyStandingWindowOutcomes(ctx, tx, completed))
	must(applyStandingWindowOutcomes(ctx, tx, completed))
	must(finishStandingWindowTrade(ctx, tx, key, "standing-test-a", actor, standingForfeit))
	withdrawn := wire.Trade{Id: "standing-test-c", Maker: actor, State: "withdrawn"}
	market.PutDetails(&withdrawn, market.TradeDetails{})
	must(applyStandingWindowOutcomes(ctx, tx, withdrawn))
	refused(closeStandingWindow(ctx, tx, key, 0))
	refused(closeStandingWindow(ctx, tx, key, 2))
	must(closeStandingWindow(ctx, tx, key, 1))
	_, err = admitStandingWindowTrade(ctx, tx, key, "standing-test-c", actor, "fixture-operation", "fixture-writer")
	refused(err)
}

func TestStandingWindowJoinAndCloseRace(t *testing.T) {
	s := standingTestStore(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	key := strings.Repeat("b", 64)
	const trade, actor = "standing-test-race", "fixture-persona"
	if err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture) VALUES ($1,'draft','buyer',$2,15000,'EUR',1000,$3,true)`, trade, actor, market.PolicyID); err != nil {
			return err
		}
		return openStandingWindow(ctx, tx, key, 3)
	}); err != nil {
		t.Fatal(err)
	}
	defer s.Pool.Exec(context.Background(), `DELETE FROM arket_v1.standing_window_trades WHERE trade_id='standing-test-race'; DELETE FROM arket_v1.trades WHERE id='standing-test-race'; DELETE FROM arket_v1.standing_windows WHERE window_key=repeat('b',64)`)
	start := make(chan struct{})
	join, closeWindow := make(chan error, 1), make(chan error, 1)
	go func() {
		<-start
		join <- pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
			_, err := admitStandingWindowTrade(ctx, tx, key, trade, actor, "fixture-operation", "fixture-writer")
			return err
		})
	}()
	go func() {
		<-start
		closeWindow <- pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error { return closeStandingWindow(ctx, tx, key, 3) })
	}()
	close(start)
	joined, closed := <-join, <-closeWindow
	if !(joined == nil && errors.Is(closed, errStandingWindow) || closed == nil && errors.Is(joined, errStandingWindow)) {
		t.Fatalf("exactly one operation must commit: join=%v close=%v", joined, closed)
	}
}

// Distinct window keys and actors hold different row locks. Only the pass
// serial is shared, so a racing second spend must roll its window back.
func TestStandingWindowSingleRedemption(t *testing.T) {
	s := standingTestStore(t)
	ctx := t.Context()
	const trade = "standing-redemption"
	_, err := s.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture)
VALUES ($1,'draft','buyer','maker',15000,'EUR',1000,$2,true)`, trade, market.PolicyID)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Pool.Exec(context.Background(), `DELETE FROM arket_v1.standing_window_trades WHERE trade_id='standing-redemption';
DELETE FROM arket_v1.standing_windows WHERE window_key IN (repeat('4',64),repeat('5',64));
DELETE FROM arket_v1.standing_spent WHERE serial='abba'; DELETE FROM arket_v1.trades WHERE id='standing-redemption'`)
	start, results := make(chan struct{}), make(chan error, 2)
	for _, digit := range []string{"4", "5"} {
		go func() {
			proof := market.StandingWindowProof{Key: strings.Repeat(digit, 64), Purpose: "open", Initial: &market.StandingPresentation{Count: 2, Serial: "abba", Signature: "cd"}}
			c := wire.TradeCommand{TradeId: trade, Actor: digit, Action: "match", CommandId: digit, Payload: `{"operation":"` + strings.Repeat(digit, 64) + `","standing":{"sender":"fixture","box":"sealed"}}`}
			<-start
			results <- pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
				_, err := reserveStandingWindow(ctx, tx, c, proof, true)
				return err
			})
		}()
	}
	close(start)
	first, second := <-results, <-results
	if first != nil {
		first, second = second, first
	}
	if first != nil || !errors.Is(second, errStandingWindow) {
		t.Fatalf("want exactly one redemption, got %v and %v", first, second)
	}
	var windows int
	if err := s.Pool.QueryRow(ctx, `SELECT count(*) FROM arket_v1.standing_windows WHERE window_key IN (repeat('4',64),repeat('5',64))`).Scan(&windows); err != nil || windows != 1 {
		t.Fatalf("surviving windows=%d, err=%v", windows, err)
	}
}
