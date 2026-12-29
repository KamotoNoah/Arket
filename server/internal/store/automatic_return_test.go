package store

import (
	"context"
	"crypto/sha256"
	"fmt"
	"slices"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func TestReturnRecoveryRequiresDurablePreparationAndExclusiveSweep(t *testing.T) {
	for _, tc := range []struct {
		name                        string
		prepared, finalized, retain bool
		seen, acknowledged, swept   bool
		want                        []returnStep
	}{
		{name: "observation without preparation", seen: true},
		{name: "cannot replace preparation", prepared: true, retain: true},
		{name: "sweep after retaining", retain: true, swept: true, want: []returnStep{returnPrepared}},
		{name: "sweep after acknowledgement", prepared: true, acknowledged: true, swept: true},
		{name: "sweep after restart with acknowledgement", prepared: true, finalized: true, swept: true},
		{name: "sweep after restart without acknowledgement", prepared: true, swept: true, want: []returnStep{returnSwept}},
		{name: "observation after restart", prepared: true, finalized: true, seen: true, want: []returnStep{returnObserved}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var run returnExecution = func(_ bool, retain func(*market.PayoutPreparation) error) (bool, bool, error) {
				if tc.retain {
					if err := retain(&market.PayoutPreparation{}); err != nil {
						return false, false, err
					}
				}
				if tc.swept {
					return tc.seen, tc.acknowledged, ErrAutomaticReturnSwept
				}
				return tc.seen, tc.acknowledged, nil
			}
			var got []returnStep
			done, ack, err := run.resume(tc.finalized, tc.prepared, func(step returnStep, p *market.PayoutPreparation) error {
				if (step == returnPrepared) != (p != nil) {
					t.Fatal("preparation must be persisted separately")
				}
				got = append(got, step)
				return nil
			})
			wantDone := slices.Contains(tc.want, returnSwept) || slices.Contains(tc.want, returnObserved)
			if !slices.Equal(got, tc.want) || done != wantDone || ack != tc.acknowledged || (err == nil) != wantDone {
				t.Fatalf("steps=%v done=%v ack=%v err=%v", got, done, ack, err)
			}
		})
	}
}

func automaticReturnFixture(t *testing.T, ctx context.Context) (*Store, wire.Trade, market.TradeDetails, string) {
	t.Helper()
	s := standingTestStore(t)
	id := "automatic-" + time.Now().Format("150405.000000000")
	input := fmt.Sprintf("%x", sha256.Sum256([]byte(id)))
	operation := fmt.Sprintf("%x", sha256.Sum256([]byte(input)))
	actor := "taker"
	trade := wire.Trade{Id: id, Maker: "maker", MakerRole: "seller", Taker: &actor, State: "refunding", Revision: "1"}
	d := market.TradeDetails{
		Arbiter: "arbiter", Outcome: "early_refund",
		Maker: market.Participant{Actor: trade.Maker}, Taker: &market.Participant{Actor: actor},
		Locks: []market.Lock{{Role: "maker_bond"}, {Role: "taker_bond", Txid: input}},
		EarlyCancellation: &market.EarlyCancellation{
			MakerTimeout: true, Penalty: &market.MakerPenalty{Operation: "penalty"},
			Returns: map[string]market.EarlyReturn{actor: {Automatic: true}},
		},
	}
	market.PutDetails(&trade, d)
	_, err := s.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details)
		VALUES ($1,'refunding','seller','maker','taker',100000,'USD',10000,$2,true,$3)`, id, market.PolicyID, trade.Details)
	if err != nil {
		t.Fatal(err)
	}
	return s, trade, d, operation
}

func TestAutomaticTimeoutUsesMatchArchive(t *testing.T) {
	ctx := t.Context()
	s, trade, d, _ := automaticReturnFixture(t, ctx)
	actor := *trade.Taker
	trade.PrincipalSats, trade.FiatMinor = "100000", "10000"
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	d.Arbiter, d.Reserve = authority.PublicKey, market.EscrowReserve
	d.PaymentMethod = "wise"
	d.PaymentOptions = []market.PaymentOption{{Method: "wise", Class: market.SpeedInstant, Seconds: market.MinWindow}}
	d.DirectFunding.FundingWindow = market.DefaultFundingWindow
	d.FundingDeadline = time.Now().Unix() - 1
	d.MatchedAt = d.FundingDeadline - d.DirectFunding.FundingWindow
	d.LatestMatchAt = d.MatchedAt + 60
	proof, err := authority.SignMatch(ctx, trade.Id, d)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchProof = &proof
	// Repeated runs can share a database. Command IDs are scoped to the
	// actor, so both commands and the recovery archive need a fresh identity.
	match := wire.TradeCommand{CommandId: "take-" + trade.Id, TradeId: trade.Id, Actor: actor, Action: "match"}
	d.TakerConsent = &wire.SignedTradeCommand{Command: match}
	market.PutDetails(&trade, d)
	before := d
	before.EarlyCancellation, before.Outcome = nil, ""
	current := trade
	market.PutDetails(&current, before)
	if _, err := s.Pool.Exec(ctx, `WITH matched AS (
		UPDATE arket_v1.trades SET state='matched',details=$2 WHERE id=$1 RETURNING id,revision,taker
	) INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,command_id,state)
		SELECT 'trade_changed',id,revision,taker,'match',$3,'matched' FROM matched`, trade.Id, current.Details, match.CommandId); err != nil {
		t.Fatal(err)
	}
	recovery := wire.CoordinatorRecovery{Account: "account-" + trade.Id, Actor: actor, TradeId: trade.Id, OperationId: match.CommandId, Phase: "match"}
	if _, err := s.SaveCoordinatorRecovery(ctx, wire.StoredCoordinatorRecovery{Recovery: recovery}); err != nil {
		t.Fatal(err)
	}
	timeout := wire.TradeCommand{CommandId: "timeout-" + trade.Id, TradeId: trade.Id, Actor: actor, ExpectedRevision: trade.Revision,
		Action: "cancel_early", Payload: `{"makerTimeout":true}`}
	result, err := s.ApplyTrade(ctx, timeout, trade, nil, time.Time{}, nil)
	if err != nil || result.Status != 200 {
		t.Fatalf("timeout failed: %d %s %v", result.Status, result.Body, err)
	}
	check := func(want bool) {
		t.Helper()
		page, err := s.CoordinatorArchive(ctx, recovery.Account, "")
		if err != nil || page.Complete != want {
			t.Fatalf("archive complete = %v, want %v: %v", page.Complete, want, err)
		}
	}
	check(true)
	// A manual cancellation with its own id still needs a separate record.
	if _, err := s.Pool.Exec(ctx, `UPDATE arket_v1.events SET command_id=$2 WHERE trade_id=$1 AND action='cancel_early'`, trade.Id, timeout.CommandId); err != nil {
		t.Fatal(err)
	}
	check(false)
}

func TestAutomaticReturnFencesWorkersAndRetainsIndependentPenalty(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	s, trade, d, operation := automaticReturnFixture(t, ctx)
	id, actor := trade.Id, *trade.Taker
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	read := func() (wire.Trade, market.TradeDetails) {
		t.Helper()
		tr, err := s.PublicTrade(ctx, id)
		must(err)
		details, err := market.ReadDetails(tr)
		must(err)
		return tr, details
	}
	competing := func(bool, func(*market.PayoutPreparation) error) (bool, bool, error) {
		t.Fatal("second worker reached the provider")
		return false, false, nil
	}
	must(s.ResumeAutomaticReturn(ctx, trade, d, operation, func(finalized bool, retain func(*market.PayoutPreparation) error) (bool, bool, error) {
		if finalized {
			t.Fatal("unexpected prior acknowledgement")
		}
		must(s.ResumeAutomaticReturn(ctx, trade, d, operation, competing))
		must(retain(&market.PayoutPreparation{Checkpoints: []string{"exact"}}))
		if current, details := read(); current.Revision != "2" || details.EarlyCancellation.Returns[actor].Preparation == nil {
			t.Fatal("preparation not committed before finalization")
		}
		must(s.SaveMakerPenalty(ctx, id, "penalty", "", true))
		return false, true, nil // acknowledged, indexing still pending
	}))
	trade, d = read()
	if trade.State != "refunding" || trade.Revision != "3" || d.EarlyCancellation.Returns[actor].Observed != "" {
		t.Fatal("acknowledgement treated as an observed return")
	}
	if err := s.ResumeAutomaticReturn(ctx, trade, d, operation, sweptAutomaticReturn); err != ErrAutomaticReturnSwept {
		t.Fatal("allowed a finalized return to be replaced with a batch", err)
	}
	must(s.ResumeAutomaticReturn(ctx, trade, d, operation, func(finalized bool, _ func(*market.PayoutPreparation) error) (bool, bool, error) {
		if !finalized {
			t.Fatal("lost finalization acknowledgement")
		}
		return true, false, nil
	}))
	must(s.ResumeAutomaticReturn(ctx, trade, d, operation, competing))
	current, details := read()
	if current.State != "refunded" || current.Revision != "4" || !details.EarlyCancellation.Penalty.Observed ||
		details.EarlyCancellation.Returns[actor].Observed != operation {
		t.Fatal("expected both independent legs to settle exactly once")
	}
}

func sweptAutomaticReturn(bool, func(*market.PayoutPreparation) error) (bool, bool, error) {
	return false, false, ErrAutomaticReturnSwept
}

func TestAutomaticReturnNotifiesOnlyTakerBeforeCompensation(t *testing.T) {
	ctx := t.Context()
	s, trade, d, operation := automaticReturnFixture(t, ctx)
	err := s.ResumeAutomaticReturn(ctx, trade, d, operation, func(_ bool, retain func(*market.PayoutPreparation) error) (bool, bool, error) {
		return true, true, retain(&market.PayoutPreparation{Checkpoints: []string{"exact"}})
	})
	if err != nil {
		t.Fatal(err)
	}
	checkPrivateTradeAlerts(t, s, trade.Id, "contribution_returned", "taker")
}

func checkPrivateTradeAlerts(t *testing.T, s *Store, id, action, recipient string) {
	t.Helper()
	ctx := t.Context()
	var seq int64
	var state string
	if err := s.Pool.QueryRow(ctx, `SELECT seq, state FROM arket_v1.events WHERE trade_id=$1 AND kind='trade_changed'
		AND actor='arbiter' AND action=$2`, id, action).Scan(&seq, &state); err != nil {
		t.Fatal(err)
	}
	for _, actor := range []string{"maker", "taker"} {
		token := id + actor
		if _, err := s.Pool.Exec(ctx, `WITH session AS (
			INSERT INTO arket_v1.sessions VALUES ($1,$2,'test',now()+interval '1 hour') RETURNING token_hash,actor
		), grant_actor AS (
			INSERT INTO arket_v1.session_actors SELECT * FROM session
		), subscriber AS (
			INSERT INTO arket_v1.telegram_subscriptions(account,version,preferences,expires_at)
			VALUES ($1,'test','{"trades":true}',now()+interval '1 hour') RETURNING account
		) INSERT INTO arket_v1.telegram_participants SELECT account,$3,$2 FROM subscriber`, token, actor, id); err != nil {
			t.Fatal(err)
		}
		expected := "review"
		if actor == recipient {
			expected = action
		}
		page, err := s.TradeUpdates(ctx, token, 0, []string{id})
		if err != nil || len(page.Updates) != 1 || page.Updates[0].Action != expected || page.Updates[0].Source != "platform" {
			t.Fatalf("%s missing its private revision: %+v %v", actor, page.Updates, err)
		}
		_, notify, err := s.Notices(ctx, token, actor, seq-1, time.Now().Unix()+3600)
		if err != nil || notify != (actor == recipient) {
			t.Fatalf("%s notice: %v %v", actor, notify, err)
		}
		var telegram bool
		err = s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM arket_v1.telegram_subscriptions s WHERE s.account=$2`+telegramTradeRecipients+`)`, seq, token).Scan(&telegram)
		// The dispatcher drops silent transitions before selecting recipients.
		if err != nil || (telegram && telegramStatus(action, state) != "") != notify {
			t.Fatalf("%s telegram: %v %v", actor, telegram, err)
		}
	}
}

func TestSweptAutomaticReturnRequiresOneWalletFollowUp(t *testing.T) {
	ctx := t.Context()
	s, trade, d, operation := automaticReturnFixture(t, ctx)
	if err := s.ResumeAutomaticReturn(ctx, trade, d, operation, sweptAutomaticReturn); err != nil {
		t.Fatal(err)
	}
	if err := s.ResumeAutomaticReturn(ctx, trade, d, operation, func(bool, func(*market.PayoutPreparation) error) (bool, bool, error) {
		t.Fatal("stale worker retried a paused contribution")
		return false, false, nil
	}); err != nil {
		t.Fatal(err)
	}
	current, err := s.PublicTrade(ctx, trade.Id)
	if err != nil {
		t.Fatal(err)
	}
	details, err := market.ReadDetails(current)
	if err != nil {
		t.Fatal(err)
	}
	leg := details.EarlyCancellation.Returns[*trade.Taker]
	if current.Revision != "2" || current.State != "refunding" || !leg.Automatic || !leg.Swept || leg.Batch || leg.Observed != "" ||
		*details.EarlyCancellation.Penalty != *d.EarlyCancellation.Penalty {
		t.Fatal("sweep must pause only the original contribution")
	}
	var events int
	if err := s.Pool.QueryRow(ctx, `SELECT count(*) FROM arket_v1.events WHERE trade_id=$1 AND revision=2 AND kind='trade_changed'
		AND actor='arbiter' AND action='return_follow_up'`, trade.Id).Scan(&events); err != nil || events != 1 {
		t.Fatalf("expected one follow-up, got %d: %v", events, err)
	}
	checkPrivateTradeAlerts(t, s, trade.Id, "return_follow_up", "taker")
}
