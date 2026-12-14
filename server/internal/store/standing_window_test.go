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

func TestStandingWindowAccounting(t *testing.T) {
	dsn := os.Getenv("ARKET_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	s, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Pool.Close()
	if err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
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
	dsn := os.Getenv("ARKET_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	s, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Pool.Close()
	if err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	inTx := func(work func(pgx.Tx) error) error {
		tx, err := s.Pool.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		if err := work(tx); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	key := strings.Repeat("b", 64)
	const trade, actor = "standing-test-race", "fixture-persona"
	if err := inTx(func(tx pgx.Tx) error {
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
		join <- inTx(func(tx pgx.Tx) error {
			_, err := admitStandingWindowTrade(ctx, tx, key, trade, actor, "fixture-operation", "fixture-writer")
			return err
		})
	}()
	go func() {
		<-start
		closeWindow <- inTx(func(tx pgx.Tx) error { return closeStandingWindow(ctx, tx, key, 3) })
	}()
	close(start)
	joined, closed := <-join, <-closeWindow
	if !(joined == nil && errors.Is(closed, errStandingWindow) || closed == nil && errors.Is(joined, errStandingWindow)) {
		t.Fatalf("exactly one operation must commit: join=%v close=%v", joined, closed)
	}
}
