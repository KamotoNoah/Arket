package store

import (
	"os"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func TestMakerPenaltyPersistsAcrossRestartAndSettlesOnce(t *testing.T) {
	dsn := os.Getenv("ARKET_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := t.Context()
	s, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	id := "penalty-" + time.Now().Format("150405.000000000")
	actor := "taker"
	tr := wire.Trade{Id: id, State: "refunding", Maker: "maker", Taker: &actor}
	d := market.TradeDetails{Arbiter: "arbiter", Outcome: "early_refund", EarlyCancellation: &market.EarlyCancellation{MakerTimeout: true, Penalty: &market.MakerPenalty{At: 100, Operation: "exact"}, Returns: map[string]market.EarlyReturn{actor: {Observed: "return"}}}}
	market.PutDetails(&tr, d)
	_, err = s.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details) VALUES ($1,'refunding','seller','maker','taker',100000,'USD',10000,$2,true,$3)`, id, market.PolicyID, tr.Details)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.SaveMakerPenalty(ctx, id, "exact", "verified-checkpoint", false); err != nil {
		t.Fatal(err)
	}
	s.Pool.Close()
	s, err = Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Pool.Close()
	saved, err := s.PublicTrade(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	data, err := market.ReadDetails(saved)
	if err != nil || data.EarlyCancellation.Penalty.FinalCheckpoint != "verified-checkpoint" {
		t.Fatal("lost penalty checkpoint")
	}
	if err = s.SaveMakerPenalty(ctx, id, "replacement", "", true); err == nil {
		t.Fatal("accepted replacement transaction")
	}
	for range 2 {
		if err = s.SaveMakerPenalty(ctx, id, "exact", "", true); err != nil {
			t.Fatal(err)
		}
	}
	saved, err = s.PublicTrade(ctx, id)
	if err != nil || saved.State != "refunded" || saved.Revision != "3" {
		t.Fatalf("unexpected final trade %s %s: %v", saved.State, saved.Revision, err)
	}
}
