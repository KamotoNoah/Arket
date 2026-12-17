package store

import (
	"crypto/rand"
	"os"
	"reflect"
	"testing"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func TestEscrowRefreshCheckpointOwnership(t *testing.T) {
	dsn := os.Getenv("ARKET_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := t.Context()
	db, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Pool.Close()
	if err := db.InitializeSchema(ctx); err != nil {
		t.Fatal(err)
	}
	trade := wire.Trade{Id: "renew-" + rand.Text(), State: "funded", Revision: "1"}
	d := market.TradeDetails{Arbiter: "arbiter", PaymentReadyAt: 1, ReadinessRenewal: &wire.SignedTradeCommand{
		Command: wire.TradeCommand{TradeId: trade.Id, CommandId: "payout", Action: "payout"},
	}}
	_, err = db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details)
		VALUES ($1,$2,'buyer','maker',100000,'USD',10000,$3,true,'{}')`, trade.Id, trade.State, market.PolicyID)
	if err != nil {
		t.Fatal(err)
	}
	signed := market.DisputeRefresh{Proof: "exact proof", Message: "exact message"}
	// Two coordinators can see the same approval and even the same batch.
	// A read after a lost SQL reply must only confirm the winning worker.
	race := func(work func() error) {
		t.Helper()
		start := make(chan struct{})
		results := make(chan error, 2)
		for range 2 {
			go func() { <-start; results <- work() }()
		}
		close(start)
		a, b := <-results, <-results
		if (a == nil) == (b == nil) {
			t.Fatalf("expected exactly one owner, got %v and %v", a, b)
		}
	}
	read := func() RefreshAttempt {
		t.Helper()
		saved, err := db.DisputeRefreshAttempt(ctx, trade, d)
		if err != nil || saved == nil {
			t.Fatalf("missing renewal attempt: %v", err)
		}
		return *saved
	}
	race(func() error {
		_, err := db.StartDisputeRefresh(ctx, trade, d, signed)
		return err
	})
	started := read()
	if started.Owner == "" || started.IntentID != "" {
		t.Fatal("missing original registration owner")
	}
	// Re-enter the write with the original attempt as if its response was lost.
	if _, err := db.saveRefreshCheckpoint(ctx, trade, d, nil, started); err != nil {
		t.Fatal(err)
	}
	foreign := started
	foreign.Owner = rand.Text()
	if receipt, err := db.SaveDisputeRefreshRegistration(ctx, trade, d, foreign, "other"); err == nil || receipt.Owner != "" {
		t.Fatal("another worker attached its own receipt")
	}
	for range 2 {
		receipt, err := db.SaveDisputeRefreshRegistration(ctx, trade, d, started, "received")
		if err != nil || !reflect.DeepEqual(receipt, read()) {
			t.Fatalf("returned registration differs from its durable receipt: %v", err)
		}
	}
	registered := read()
	if registered.Owner != started.Owner || registered.IntentID != "received" {
		t.Fatal("exact registration not saved for restart")
	}
	if _, err := db.SaveDisputeRefreshRegistration(ctx, trade, d, started, "different"); err == nil {
		t.Fatal("overwrote the original registration")
	}
	race(func() error {
		_, err := db.BindDisputeRefreshBatch(ctx, trade, d, registered, "commitment", "leaf")
		return err
	})
	bound := read()
	if bound.Owner == "" || bound.Owner == started.Owner || bound.Commitment != "commitment" || bound.Leaf != "leaf" {
		t.Fatal("missing the signing worker's exact checkpoint")
	}
	if _, err := db.saveRefreshCheckpoint(ctx, trade, d, &registered, bound); err != nil {
		t.Fatal(err)
	}
	if _, err := db.BindDisputeRefreshBatch(ctx, trade, d, registered, "commitment", "leaf"); err == nil {
		t.Fatal("a restarted signer acquired an already bound session")
	}
	race(func() error { return db.ReleaseRefreshSignatures(ctx, trade, d, bound) })
	sent := read()
	if !sent.SignaturesReleased || sent.Owner == bound.Owner || sent.CanRecover(1<<60) {
		t.Fatal("released signatures must remain bound to one candidate")
	}
}
