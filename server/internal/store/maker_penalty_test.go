package store

import (
	"os"
	"slices"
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

func TestExpiredReturnReservesOnlyReviewedRevisionAndCompletesOnce(t *testing.T) {
	dsn := os.Getenv("ARKET_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := t.Context()
	s, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Pool.Close()
	if err = s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	id := "expiry-" + time.Now().Format("150405.000000000")
	d := market.TradeDetails{PublicUntil: 100, LatestMatchAt: 100, DirectFunding: &wire.DirectFundingTerms{FundingWindow: 7200}, Arbiter: "arbiter"}
	tr := wire.Trade{Id: id, Maker: "maker", Revision: "1", State: "listed"}
	market.PutDetails(&tr, d)
	_, err = s.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details) VALUES ($1,'listed','seller','maker',100000,'USD',10000,$2,true,$3)`, id, market.PolicyID, tr.Details)
	if err != nil {
		t.Fatal(err)
	}
	for _, now := range []int64{7299, 7300} {
		ids, err := s.DueMakerPenalties(ctx, id[:len(id)-1], now)
		if err != nil || slices.Contains(ids, id) != (now == 7300) {
			t.Fatalf("due at %d: %v %v", now, ids, err)
		}
	}
	claim := &market.MakerPenalty{Operation: "same-transaction", At: 7300}
	for _, want := range []bool{true, false} {
		ok, err := s.ReserveExpiredReturn(ctx, tr, d, claim)
		if err != nil || ok != want {
			t.Fatal(ok, err)
		}
	}
	for range 2 {
		if err = s.SaveMakerPenalty(ctx, id, claim.Operation, "", true); err != nil {
			t.Fatal(err)
		}
	}
	final, err := s.PublicTrade(ctx, id)
	if err != nil || final.State != "withdrawn" || final.Revision != "3" {
		t.Fatal(final.State, final.Revision, err)
	}
	old, err := market.ReadDetails(final)
	if err != nil {
		t.Fatal(err)
	}
	old.Generation = "previous"
	old.Maker.Key = "old-key"
	market.PutDetails(&final, old)
	if _, err = s.Pool.Exec(ctx, `UPDATE arket_v1.trades SET details=$2 WHERE id=$1`, id, final.Details); err != nil {
		t.Fatal(err)
	}
	replacement := final
	replacement.State = "draft"
	replacement.FiatMinor = "10000"
	replacement.PrincipalSats = "100000"
	next := old
	next.Generation = "replacement"
	next.Maker.Key = "new-key"
	next.ExpiryReturn = nil
	next.Outcome = ""
	market.PutDetails(&replacement, next)
	c := wire.TradeCommand{TradeId: id, Actor: tr.Maker, ExpectedRevision: final.Revision}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	for _, want := range []bool{true, false} {
		ok, err := resetReturnedOffer(ctx, tx, c, old.Generation, replacement, nil)
		if err != nil || ok != want {
			t.Fatal("renewal", ok, err)
		}
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	renewed, err := s.PublicTrade(ctx, id)
	if err != nil || renewed.Revision != "4" || renewed.State != "draft" || renewed.Maker != tr.Maker {
		t.Fatal(renewed.State, renewed.Revision, err)
	}

}
