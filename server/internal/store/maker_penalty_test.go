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
	if err = s.InitializeSchema(ctx); err != nil {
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
	log, err := s.AdminSnapshot(ctx, AdminQuery{View: "activity", TradeId: id})
	if err != nil || len(log.Activity) != 2 || log.Activity[0].ActorRole == nil || *log.Activity[0].ActorRole != "arbiter" {
		t.Fatalf("missing platform attribution in dashboard: %+v %v", log.Activity, err)
	}
	if _, err = s.Pool.Exec(ctx, `WITH session AS (
		INSERT INTO arket_v1.sessions VALUES ($1,'taker','test',now()+interval '1 hour') RETURNING token_hash,actor)
		INSERT INTO arket_v1.session_actors SELECT * FROM session`, id); err != nil {
		t.Fatal(err)
	}
	page, err := s.TradeUpdates(ctx, id, 0, []string{id})
	updates := page.Updates
	if err != nil || len(updates) != 1 || updates[0].Source != "platform" || updates[0].Action != "maker_penalty" {
		t.Fatalf("wrong source for penalty update: %+v %v", updates, err)
	}
	if page.Cursor == "" || page.Next != "" {
		t.Fatal("missing market cursor on a private head")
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
	if err = s.InitializeSchema(ctx); err != nil {
		t.Fatal(err)
	}
	id := "expiry-" + time.Now().Format("150405.000000000")
	const latestMatch = 1700000100
	d := market.TradeDetails{PublicUntil: latestMatch, LatestMatchAt: latestMatch, DirectFunding: wire.DirectFundingTerms{FundingWindow: 7200}, Arbiter: "arbiter"}
	tr := wire.Trade{Id: id, Maker: "maker", Revision: "1", State: "listed"}
	market.PutDetails(&tr, d)
	_, err = s.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details) VALUES ($1,'listed','seller','maker',100000,'USD',10000,$2,true,$3)`, id, market.PolicyID, tr.Details)
	if err != nil {
		t.Fatal(err)
	}
	maturity := latestMatch + d.DirectFunding.FundingWindow
	for _, now := range []int64{maturity - 1, maturity} {
		ids, err := s.DueMakerPenalties(ctx, id[:len(id)-1], now)
		if err != nil || slices.Contains(ids, id) != (now == maturity) {
			t.Fatalf("due at %d: %v %v", now, ids, err)
		}
	}
	claim := &market.MakerPenalty{Operation: "same-transaction", At: maturity}
	for _, want := range []bool{true, false} {
		ok, err := s.ReserveExpiredReturn(ctx, tr, d, claim)
		if err != nil || ok != want {
			t.Fatal(ok, err)
		}
	}
	if err = s.RegisterExpiredReturn(ctx, id, claim.Operation, func() (string, bool, error) {
		return "verified-checkpoint", false, nil
	}); err != nil {
		t.Fatal(err)
	}
	// A stale monitor cannot release the reservation once finalization is possible.
	if err = s.RegisterExpiredReturn(ctx, id, claim.Operation, func() (string, bool, error) {
		t.Fatal("rechecked a saved checkpoint for sweep recovery")
		return "", true, nil
	}); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err = s.SaveMakerPenalty(ctx, id, claim.Operation, "", true); err != nil {
			t.Fatal(err)
		}
	}
	final, err := s.PublicTrade(ctx, id)
	if err != nil || final.State != "withdrawn" || final.Revision != "4" {
		t.Fatal(final.State, final.Revision, err)
	}
	old, err := market.ReadDetails(final)
	if err != nil {
		t.Fatal(err)
	}
	if old.ExpiryReturn == nil || old.ExpiryReturn.FinalCheckpoint != "verified-checkpoint" {
		t.Fatal("lost the verified checkpoint")
	}
	old.Generation = "previous"
	old.DirectFunding.AutoPairSellerMaxSats = "100000"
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
	if ok, err := resetReturnedOffer(ctx, tx, c, old.Generation, replacement, nil); err != nil || ok {
		t.Fatal("renewal carried forward the old sale authority", ok, err)
	}
	next.DirectFunding.AutoPairSellerMaxSats = ""
	if old.DirectFunding.AutoPairSellerMaxSats != "100000" {
		t.Fatal("changing a renewed offer modified the original signed sale limit")
	}
	market.PutDetails(&replacement, next)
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
	if err != nil || renewed.Revision != "5" || renewed.State != "draft" || renewed.Maker != tr.Maker {
		t.Fatal(renewed.State, renewed.Revision, err)
	}

}

func TestPausedRolloverPreservesOnlyBuyerJointReadiness(t *testing.T) {
	ctx := t.Context()
	s, trade, old, _ := listedSale(t)
	// The offer is eligible for joint funding, but the maker chose to
	// publish the deposit alone. Renewal moves only that deposit.
	old.OfflinePairing, old.PublicUntil = nil, time.Now().Unix()-1
	old.Maker.Key = "original"
	c := wire.TradeCommand{TradeId: trade.Id, Actor: trade.Maker, Action: "draft", ExpectedRevision: trade.Revision}
	for _, role := range []wire.TradeMakerRole{"seller", "buyer"} {
		t.Run(string(role), func(t *testing.T) {
			tx, err := s.Pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback(ctx)
			old.DirectFunding = wire.DirectFundingTerms{FundingWindow: market.DefaultFundingWindow, AutoPairBuyer: role == "buyer", ReadyOnJoint: true}
			market.PutDetails(&trade, old)
			if _, err = tx.Exec(ctx, `UPDATE arket_v1.trades SET state='paused',maker_role=$2,details=$3 WHERE id=$1`, trade.Id, role, trade.Details); err != nil {
				t.Fatal(err)
			}
			replacement, next := trade, old
			replacement.State, replacement.MakerRole = "draft", role
			replacement.FiatCurrency, replacement.FiatMinor, replacement.PrincipalSats = "USD", "10000", "100000"
			next.Generation, next.Maker.Key, next.Locks = "renewed", "fresh", nil
			next.Rollover = &market.MakerPenalty{Operation: "rollover"}
			want := role == "buyer"
			for _, ready := range []bool{!want, want} {
				next.DirectFunding.ReadyOnJoint = ready
				market.PutDetails(&replacement, next)
				if ok, err := resetReturnedOffer(ctx, tx, c, old.Generation, replacement, nil); err != nil || ok != (ready == want) {
					t.Fatalf("renewal with readyOnJoint=%v: accepted=%v, error=%v", ready, ok, err)
				}
			}
		})
	}
}

func TestRolloverCheckpointIsBoundToOneOperation(t *testing.T) {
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
	if err = s.InitializeSchema(ctx); err != nil {
		t.Fatal(err)
	}
	id := "rollover-" + time.Now().Format("150405.000000000")
	tr := wire.Trade{Id: id}
	market.PutDetails(&tr, market.TradeDetails{Rollover: &market.MakerPenalty{Operation: "accepted"}})
	_, err = s.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details) VALUES ($1,'draft','seller','maker',100000,'USD',10000,$2,true,$3)`, id, market.PolicyID, tr.Details)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Pool.Exec(ctx, `DELETE FROM arket_v1.trades WHERE id=$1`, id)
	for _, attempt := range []struct {
		op, signed string
		want       bool
	}{
		{"previous", "stale", false},
		{"accepted", "first", true},
		{"accepted", "second", false},
	} {
		if saved, err := s.SaveRolloverCheckpoint(ctx, id, attempt.op, attempt.signed); err != nil || saved != attempt.want {
			t.Fatal(attempt, saved, err)
		}
	}
	current, err := s.PublicTrade(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	d, err := market.ReadDetails(current)
	if err != nil || d.Rollover == nil || d.Rollover.FinalCheckpoint != "first" || current.Revision != "1" {
		t.Fatal("a competing writer replaced the checkpoint or public revision", d.Rollover, current.Revision, err)
	}
}
