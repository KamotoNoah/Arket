package store

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

// The market suite verifies SDK signatures. Here independent wallets
// have passed preflight before either one owns the listing. Only the winner
// may dispatch, even if the caller loses the reply before receiving a txid.
func TestJointDispatch(t *testing.T) {
	for _, outcome := range []string{"late return", "seller spent coins", "maker bond expired"} {
		t.Run(outcome, func(t *testing.T) { testJointDispatch(t, outcome, false) })
	}
	for _, outcome := range []string{"late return", "seller spent coins", "grant changed", "sale reserved"} {
		t.Run("seller offer/"+outcome, func(t *testing.T) { testJointDispatch(t, outcome, true) })
	}
}

func testJointDispatch(t *testing.T, outcome string, seller bool) {
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	s, trade, d, _ := listedSale(t)
	authority, err := market.NewAuthority("")
	check(err)
	key := func(label string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(trade.Id+label))) }
	d.Generation = "421f691a-3964-42f0-862e-f424d3f0b9ec"
	d.OfflinePairing = &market.OfflinePairing{Joint: true, LimitSats: "0"}
	d.Arbiter, d.Operator = authority.PublicKey, key("operator")
	d.DirectFunding = wire.DirectFundingTerms{FundingWindow: market.DefaultFundingWindow, AutoPairBuyer: true}
	d.PaymentMethod = "wise"
	d.PaymentOptions = []market.PaymentOption{{Method: "wise", Seconds: market.MinWindow}}
	trade.MakerRole = "buyer"
	if seller {
		trade.MakerRole = "seller"
		d.OfflinePairing.LimitSats, d.SalePermit = "110000", strings.Repeat("11", 64)
		d.DirectFunding.AutoPairBuyer, d.DirectFunding.ReadyOnJoint = false, true
	}
	trade.PrincipalSats, trade.FiatMinor = "100000", "10000"
	trade.MaximumSats, trade.MaximumFiatMinor = &trade.PrincipalSats, &trade.FiatMinor
	market.PutDetails(&trade, d)
	_, err = s.Pool.Exec(ctx, `UPDATE arket_v1.trades SET maker_role=$3,details=$2,maximum_sats=principal_sats,maximum_fiat_minor=fiat_minor WHERE id=$1`, trade.Id, trade.Details, trade.MakerRole)
	check(err)
	tx, err := s.Pool.Begin(ctx)
	check(err)
	defer tx.Rollback(ctx)
	grant := market.OfflineGrant{PendingProof: "buyer lookup", Consent: wire.SignedTradeCommand{Signature: "buyer approval"}}
	if seller {
		grant.Consent.Command.Payload = `{"permit":"` + d.SalePermit + `"}`
	}
	check(reserveOfflinePairing(ctx, tx, trade, &WriterPreparation{OfflineGrant: &grant, Command: wire.WriterCommand{OperationId: d.Locks[0].Txid}}))
	check(tx.Commit(ctx))
	rate, err := authority.SignRate(ctx, wire.ExchangeRate{Currency: "USD", Rate: "100000", Source: wire.MarketRateSource, AsOf: time.Now().UTC().Format(time.RFC3339Nano)})
	check(err)
	type contender struct {
		writer   wire.WriterCommand
		take     wire.SignedTradeCommand
		review   market.TakeReview
		dispatch TradeDispatch
	}
	prepare := func(label string) contender {
		t.Helper()
		op, account, actor := key(label+":operation"), key(label+":account"), key(label+":actor")
		p := market.TradePayload{Generation: d.Generation, Operation: op, Take: &wire.TakeTerms{Joint: &wire.JointContribution{Checkpoints: []string{key(label + ":wallet")}}}}
		payload, err := json.Marshal(p)
		check(err)
		signed := wire.SignedTradeCommand{Command: wire.TradeCommand{Actor: actor, Action: "match", TradeId: trade.Id, CommandId: label, ExpectedRevision: trade.Revision, Payload: string(payload)}, Signature: label}
		receipt := wire.StoredCoordinatorRecovery{Recovery: wire.CoordinatorRecovery{Account: account, Authority: d.Arbiter, Actor: actor, OperationId: label, Generation: d.Generation, TradeId: trade.Id, Phase: "match", RequestDigest: market.TradeDigest(signed.Command)}, Signature: "stored"}
		signed.Recovery = &receipt.Recovery
		review := market.TakeReview{Candidate: trade, Terms: d, ActiveSigner: d.Operator}
		review.Candidate.Taker = &actor
		review.Terms.AcceptedRate, review.Terms.TakerConsent = &rate, &signed
		review.Terms.Locks = []market.Lock{{Role: "maker_bond", Txid: op}, {Role: "taker_bond", Txid: op, Vout: 1}}
		window := market.StandingWindowProof{Key: key(label + ":window"), Purpose: "open", Initial: &market.StandingPresentation{New: true}}
		_, err = s.PrepareTake(ctx, signed, review, receipt, window, op, key(label+":return"))
		check(err)
		cmd := wire.WriterCommand{Key: account, Device: key(label + ":device"), Action: "claim", CommandId: "claim", ExpectedFence: "0"}
		cmd.Scope = &struct {
			Actor      string `json:"actor"`
			Generation string `json:"generation"`
			TradeId    string `json:"trade_id"`
		}{actor, d.Generation, trade.Id}
		claim, err := s.Writer(ctx, cmd)
		check(err)
		if claim.Status != 200 {
			t.Fatalf("claim: %s", claim.Body)
		}
		cmd.Action, cmd.CommandId, cmd.ExpectedFence, cmd.Digest, cmd.OperationId, cmd.Phase = "dispatch", "dispatch", "1", key(label+":digest"), op, "submit"
		dispatch := TradeDispatch{
			StoredCoordinatorRecovery: wire.StoredCoordinatorRecovery{Signature: "saved", Recovery: wire.CoordinatorRecovery{Account: account, TradeId: trade.Id, Authority: d.Arbiter, Generation: d.Generation, OperationId: op, Phase: "submit"}},
			CheckTrade:                func(wire.Trade, bool) error { return errors.New("unexpected independent dispatch") },
			PrepareJoint: func(current wire.Trade, consent wire.SignedTradeCommand, g market.OfflineGrant) (market.Submission, error) {
				if trade.Id != current.Id || consent.Command != signed.Command || g.PendingProof != grant.PendingProof {
					return market.Submission{}, errors.New("wrong approval")
				}
				return market.Submission{SignedArkTx: label, PendingProof: g.PendingProof}, nil
			},
		}
		return contender{cmd, signed, review, dispatch}
	}
	winner, other, unsent := prepare("winner"), prepare("other"), prepare("unsent")
	var premature bool
	check(s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.pending_observations WHERE trade_id=$1 AND due<expires_at)`, trade.Id).Scan(&premature))
	if premature {
		t.Fatal("scheduled an Ark lookup before joint dispatch")
	}
	closeUnsent := func(o contender) bool {
		t.Helper()
		closed, err := s.CloseUnsentJoint(ctx, o.take.Command, *o.take.Recovery, o.writer.OperationId)
		check(err)
		return closed
	}
	if closeUnsent(unsent) {
		t.Fatal("closed a current take before dispatch")
	}
	if err = other.dispatch.check(ctx, s.Pool, other.writer, false); err != nil || other.dispatch.joint == nil {
		t.Fatalf("second preflight: %v", err)
	}
	calls := 0
	sale := d.Locks[0].Txid + ":1"
	if outcome == "sale reserved" {
		sibling, err := s.Pool.Exec(ctx, `WITH sibling AS (
			INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture)
			SELECT id||'-sibling',state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture FROM arket_v1.trades WHERE id=$1 RETURNING id
		) INSERT INTO arket_v1.trade_bitcoin_inputs SELECT $2,id,$3,$4 FROM sibling`, trade.Id, sale, d.Generation, key("spent"))
		check(err)
		if sibling.RowsAffected() != 1 {
			t.Fatal("failed to reserve sibling sale")
		}
	}
	submit := func(o contender) Result {
		t.Helper()
		inputs := []string{o.writer.OperationId + ":0"}
		if seller {
			inputs = append(inputs, d.Locks[0].Txid+":0", sale)
		}
		res, err := s.ExecuteWriter(ctx, o.writer, o.dispatch, func(context.Context) error {
			if outcome == "grant changed" {
				_, err := s.Pool.Exec(ctx, `UPDATE arket_v1.commands SET result=$1 WHERE actor=$2 AND command_id=$3`, []byte("{}"), escrowReservationOwner, "offline-pairing:"+d.Locks[0].Txid)
				return err
			}
			return nil
		}, func(context.Context) ([]byte, error) {
			calls++
			return nil, errors.New("lost Ark reply")
		}, inputs...)
		check(err)
		return res
	}
	if outcome == "grant changed" || outcome == "sale reserved" {
		res := submit(winner)
		status, err := s.ReadTakeStatus(ctx, winner.take.Command, *winner.take.Recovery, winner.writer.OperationId, d.Arbiter)
		check(err)
		if res.Status != 409 || !strings.Contains(string(res.Body), "joint_sale_unavailable") || calls != 0 || status.State != "refused" {
			t.Fatalf("changed sale authorized a submission: %s, calls %d, status %s", res.Body, calls, status.State)
		}
		return
	}
	if res := submit(winner); res.Status != 409 || !strings.Contains(string(res.Body), "financial_uncertain") || calls != 1 {
		t.Fatalf("lost reply %s, calls %d", res.Body, calls)
	}
	if res := submit(winner); !res.Replayed || calls != 1 {
		t.Fatalf("resent an uncertain transaction: %s", res.Body)
	}
	if seller {
		var owner string
		check(s.Pool.QueryRow(ctx, `SELECT operation_id FROM arket_v1.trade_bitcoin_inputs WHERE point=$1 AND trade_id=$2`, sale, trade.Id).Scan(&owner))
		if owner != winner.writer.OperationId {
			t.Fatal("lost sale reservation")
		}
	}
	_, saved, g, ok, err := s.JointDispatch(ctx, winner.take.Command)
	check(err)
	if !ok || saved.SignedArkTx != "winner" || g.PendingProof != grant.PendingProof {
		t.Fatal("lost exact private funding or lookup")
	}
	status := func(o contender) wire.TakeStatus {
		t.Helper()
		got, err := s.ReadTakeStatus(ctx, o.take.Command, *o.take.Recovery, o.writer.OperationId, d.Arbiter)
		check(err)
		return got
	}
	if pending := status(winner); pending.State != "prepared" || pending.AwaitingMatch == nil || !*pending.AwaitingMatch {
		t.Fatalf("lost observation: %+v", pending)
	}
	if closeUnsent(winner) {
		t.Fatal("retired an attempted payment")
	}
	// A stale preflight must fail the commit-time reservation too.
	conn, err := s.Pool.Acquire(ctx)
	check(err)
	err = armWriter(ctx, conn, market.WriterKey(other.writer), other.writer, other.dispatch)
	conn.Release()
	if !errors.Is(err, ErrTakeAdmission) {
		t.Fatalf("stale preflight overwrote the winner: %v", err)
	}
	if res := submit(other); res.Status != 409 || !strings.Contains(string(res.Body), "take_admission") || calls != 1 || status(other).State != "refused" {
		t.Fatalf("second writer: %s, calls %d", res.Body, calls)
	}
	if _, _, _, found, e := s.JointDispatch(ctx, other.take.Command); e != nil || found {
		t.Fatal("another wallet recovered the winning transaction")
	}
	for _, action := range []wire.TradeCommandAction{"withdraw", "pause", "match"} {
		cmd := wire.TradeCommand{TradeId: trade.Id, Action: action, Actor: trade.Maker, CommandId: trade.Id + string(action), ExpectedRevision: trade.Revision}
		r, err := s.ApplyTrade(ctx, cmd, trade, nil, time.Time{}, nil)
		check(err)
		if r.Status != 409 || !strings.Contains(string(r.Body), "funding_pending") {
			t.Fatalf("%s raced the pending spend: %s", action, r.Body)
		}
	}
	// Even if the offer expires before the reply arrives, a rollover must
	// not archive the order and discard the pending buyer approval.
	roll, err := s.Pool.Begin(ctx)
	check(err)
	defer roll.Rollback(ctx)
	old, next := d, d
	old.PublicUntil = time.Now().Unix() - 1
	expired, replacement := trade, trade
	market.PutDetails(&expired, old)
	_, err = roll.Exec(ctx, `UPDATE arket_v1.trades SET details=$2 WHERE id=$1`, trade.Id, expired.Details)
	check(err)
	next.Maker.Key, next.Generation = key("new maker"), key("new generation")
	next.Rollover = &market.MakerPenalty{Operation: key("rollover")}
	market.PutDetails(&replacement, next)
	renew := wire.TradeCommand{TradeId: trade.Id, Actor: trade.Maker, Action: "draft", ExpectedRevision: trade.Revision}
	if reset, e := resetReturnedOffer(ctx, roll, renew, d.Generation, replacement, nil); reset || !errors.Is(e, errJointPending) {
		t.Fatalf("renewed over a pending joint dispatch: %v %v", reset, e)
	}
	check(roll.Rollback(ctx))
	c, id := winner.take.Command, winner.writer.OperationId
	// The current quote may have expired by the time the observer wakes.
	// Its receipt must still recover this exact take and nothing else.
	_, err = s.Pool.Exec(ctx, `UPDATE arket_v1.pending_observations SET due='-infinity' WHERE actor=$1 AND command_id=$2 AND expires_at='infinity'`, c.Actor, c.CommandId)
	check(err)
	resumed := false
	_, err = s.ObservePending(ctx, d.Arbiter, func(job PendingObservation) (bool, error) {
		resumed = job.Signed.Command == c && job.Operation == id && job.Signed.Recovery != nil && job.Signed.Recovery.Account == winner.writer.Key
		return false, nil
	})
	check(err)
	if !resumed {
		t.Fatal("pending dispatch lost its approval or archive")
	}
	resume := func(e error) error {
		return s.ResumeJointFunding(ctx, trade, c, d.Locks[0], id, func() (bool, error) { return false, e })
	}
	if err = resume(context.DeadlineExceeded); !errors.Is(err, context.DeadlineExceeded) || status(winner).State != "prepared" {
		t.Fatalf("unconfirmed spend released the winner: %v", err)
	}
	if outcome != "late return" {
		expired := outcome == "maker bond expired"
		conflict := &JointExcluded{}
		if expired {
			conflict.Expiry = &market.MakerPenalty{Operation: key("expiry")}
			if resume(conflict) == nil || status(winner).State != "prepared" {
				t.Fatal("unobserved expiry displaced the winning take")
			}
			conflict.Expiry.Observed = true
		}
		check(resume(conflict))
		after, _, _, pending, err := s.JointDispatch(ctx, c)
		check(err)
		if pending || status(winner).State != "refused" {
			t.Fatal("excluded funding still owns the offer")
		}
		if expired {
			details, err := market.ReadDetails(after)
			check(err)
			if after.State != "withdrawn" || details.ExpiryReturn == nil || *details.ExpiryReturn != *conflict.Expiry || details.JointReturn != nil {
				t.Fatal("missing observed maker expiry")
			}
		} else {
			if after.State != "listed" || after.Revision != trade.Revision {
				t.Fatal("unspent maker bond was retired")
			}
			if res := submit(unsent); res.Status != 409 || !strings.Contains(string(res.Body), "financial_uncertain") || calls != 2 {
				t.Fatalf("next seller could not use the released offer: %s", res.Body)
			}
		}
		return
	}
	for _, expiry := range []time.Time{{}, time.Now().Add(24 * time.Hour)} {
		if _, e := s.AuthorizeJointReturn(ctx, winner.review, expiry, authority); e == nil || !strings.Contains(e.Error(), "joint") {
			t.Fatalf("claim without proof of ineligibility: %v", e)
		}
	}
	// A confirmed late return is the only alternative to committing a match.
	// Model the exact signed refund already tested in the market suite.
	savedReturn := TakeReturn{Automatic: true, Submission: market.Submission{SignedArkTx: "late refund"}}
	raw, err := json.Marshal(savedReturn)
	check(err)
	_, err = s.Pool.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES ($1,$2,$3,200,$4)`,
		d.Arbiter, "take-return:"+id, market.TradeDigest(c), raw)
	check(err)
	if s.FinishJointReturn(ctx, c, id) == nil {
		t.Fatal("closed the offer before the refund was observed")
	}
	if _, e := s.AuthorizeJointReturn(ctx, other.review, time.Now(), authority); e == nil {
		t.Fatal("other trader claimed the late return")
	}
	prior, err := s.AuthorizeJointReturn(ctx, winner.review, time.Now(), authority)
	check(err)
	if !prior.Automatic || prior.SignedArkTx != savedReturn.SignedArkTx {
		t.Fatal("replaced approved late return")
	}
	// Acknowledgement is not observation. A restart must recover the
	// same prepared refund and never submit a second payout.
	refundID := key("late refund")
	done, err := s.ResumeJointReturn(ctx, trade, c, winner.review.Terms, refundID, prior, func(finalized bool, retain func(*market.PayoutPreparation) error) (bool, bool, error) {
		if finalized {
			t.Fatal("unsubmitted refund is already final")
		}
		return false, true, retain(&market.PayoutPreparation{})
	})
	check(err)
	if done || s.FinishJointReturn(ctx, c, id) == nil {
		t.Fatal("closed on a provider acknowledgement")
	}
	checkSibling := func(want string) {
		t.Helper()
		spent, _, err := observedSaleSpend(ctx, s.Pool, trade.Id+"-sibling", sale, "")
		check(err)
		if spent != want {
			t.Fatalf("sibling sale spend = %q, want %q", spent, want)
		}
	}
	checkSibling("")
	recovered, err := s.SavedTakeReturn(ctx, c, id, d.Arbiter)
	check(err)
	if recovered == nil || recovered.Preparation == nil {
		t.Fatal("lost late refund preparation")
	}
	done, err = s.ResumeJointReturn(ctx, trade, c, winner.review.Terms, refundID, *recovered, func(finalized bool, _ func(*market.PayoutPreparation) error) (bool, bool, error) {
		if !finalized {
			t.Fatal("resubmitted an acknowledged refund")
		}
		return true, false, nil
	})
	check(err)
	if !done {
		t.Fatal("joint return never recorded observation")
	}
	check(s.FinishJointReturn(ctx, c, id))
	after, _, _, pending, err := s.JointDispatch(ctx, c)
	check(err)
	details, err := market.ReadDetails(after)
	check(err)
	if pending || after.State != "withdrawn" || details.JointReturn == nil || details.JointReturn.Take.Command != c || details.JointReturn.Approval.Signature != grant.Consent.Signature {
		t.Fatal("late return lost its receipt or kept the offer open")
	}
	if seller {
		checkSibling(id)
	}
	if r := status(winner); r.State != "return_authorized" || r.Payout != nil {
		t.Fatalf("authorized duplicate refund: %+v", r)
	}
	if !closeUnsent(unsent) || !closeUnsent(unsent) || status(unsent).State != "refused" {
		t.Fatal("did not retire a stale unsent take")
	}
	for _, o := range []contender{winner, other, unsent} {
		var preserved bool
		check(s.Pool.QueryRow(ctx, `SELECT outcome IS NOT DISTINCT FROM 0 FROM arket_v1.standing_window_trades WHERE actor=$1 AND trade_id=$2`, o.take.Command.Actor, trade.Id).Scan(&preserved))
		if !preserved {
			t.Fatalf("unresolved standing for %s", o.take.Signature)
		}
	}
}
