package httpapi

import (
	"context"

	"encoding/hex"
	"encoding/json"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"

	"errors"
	"github.com/arkade-os/arkd/pkg/client-lib/identity"
)

func earlyProposal(t *testing.T, f cancellationFixture, trade wire.Trade, actor string) market.Submission {
	t.Helper()
	raw, _ := json.Marshal(map[string]any{"trade": trade, "actor": actor, "checkpoint": f.authority.CheckpointScript})
	cmd := walletfixture.Command(t.Context(), `import fs from 'node:fs';import {CSVMultisigTapscript} from '@arkade-os/sdk';import {earlyReturnTrade} from './web/src/trade/model.ts';import {payoutTemplate} from './web/src/trade/model.ts';import {psbtString} from './web/src/wallet/psbt.ts';const f=JSON.parse(fs.readFileSync(0,'utf8'));const wallet={serverUnrollScript:CSVMultisigTapscript.decode(Buffer.from(f.checkpoint,'hex'))};const x=payoutTemplate(wallet,earlyReturnTrade(f.trade,f.actor));process.stdout.write(JSON.stringify({signedArkTx:psbtString(x.arkTx),checkpointTxs:x.checkpoints.map(psbtString),pendingProof:psbtString(x.proof)}));`)
	cmd.Stdin = strings.NewReader(string(raw))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("SDK template: %v %s", err, out)
	}
	var payout market.Submission
	if err = json.Unmarshal(out, &payout); err != nil {
		t.Fatal(err)
	}
	return payout
}

func TestAutomaticReturnIncludesSellerPrincipalAfterBuyerMakerCancels(t *testing.T) {
	api, maker, seller, _, listed, reader := fundedBuyerListing(t, nil)
	p := seller.fundFixtureTake(t, listed, reader, "12346", nil)
	p.ReturnIfCancelled = true
	take := seller.prepareFixtureTake(t, listed, p)
	var match, cancellation wire.Receipt
	seller.call(t, "command", take, 200, &match)
	d, err := market.ReadDetails(match.Trade)
	if err != nil {
		t.Fatal(err)
	}
	reader.filterPoints = true
	api.Offchain = &pendingExecutionTransport{}
	payout := earlyProposal(t, cancellationFixture{authority: api.TradeAuthority}, match.Trade, maker.actor)
	command := tradeSigned(maker, match.Trade, "cancel_early", market.TradePayload{
		Generation: d.Generation, PreviousState: "matched", Locks: d.Locks, Payout: &payout,
	})
	maker.call(t, "command", command, 200, &cancellation)
	trade := cancellation.Trade
	d, err = market.ReadDetails(trade)
	if err != nil || !pendingAutomaticReturn(trade, d) {
		t.Fatal("missing automatic seller return", err)
	}
	plan, err := market.EarlyReturnPlan(trade, d, seller.actor)
	if err != nil {
		t.Fatal(err)
	}
	leg := d.EarlyCancellation.Returns[seller.actor]
	if err := market.EarlyReturnApproved(trade, plan, leg.Payout); err != nil {
		t.Fatal(err)
	}
	tx, err := market.ParsePSBT(leg.Payout.SignedArkTx)
	if err != nil || tx.UnsignedTx.TxOut[0].Value != p.Locks[0].Value || p.Locks[0].Value <= market.Bond(trade, "taker_bond") {
		t.Fatal("seller must recover the principal and full deposit", err)
	}
	p.ReturnIfCancelled = false
	other := signFixtureTrade(seller, listed, "match", p)
	plan.TakerConsent, plan.ReleaseConsent = &other, &other
	if market.EarlyReturnApproved(trade, plan, leg.Payout) == nil {
		t.Fatal("an ordinary signed losing-take return cannot authorize a maker cancellation")
	}
}

func TestEarlyCancellationExactPenaltyAndIndependentReturn(t *testing.T) {
	for _, maker := range []string{"buyer", "seller"} {
		for _, side := range []string{"buyer", "seller"} {
			t.Run(maker+"/"+side, func(t *testing.T) {
				t.Parallel()
				// Both roles use only their own contribution under the paired scripts.
				f := fundedCancellation(t, maker, "matched")
				actor, peer := f.buyer, f.seller
				if side == "seller" {
					actor, peer = peer, actor
				}
				d, _ := market.ReadDetails(f.trade)
				allCoins := slices.Clone(f.reader.coins)
				selectCoins := func(owner string) {
					f.reader.coins = nil
					for i, l := range d.Locks {
						if market.LockOwner(f.trade, l.Role) == owner {
							f.reader.coins = append(f.reader.coins, allCoins[i])
						}
					}
				}
				payout := earlyProposal(t, f, f.trade, actor.actor)
				payload := market.TradePayload{Generation: d.Generation, PreviousState: "matched", Locks: d.Locks, Payout: &payout}
				command := tradeSigned(actor, f.trade, "cancel_early", payload)
				selectCoins(side)
				var receipt wire.Receipt
				actor.call(t, "command", command, 200, &receipt)
				accepted := receipt.Trade
				got, _ := market.ReadDetails(accepted)
				leg := got.EarlyCancellation.Returns[actor.actor]
				plan, err := market.EarlyReturnPlan(accepted, got, actor.actor)
				if err != nil {
					t.Fatal(err)
				}
				if err = market.ValidatePayout(accepted, plan, leg.Payout, f.authority.CheckpointScript, d.Arbiter); err != nil {
					t.Fatal(err)
				}
				outputs, err := market.PayoutOutputs(accepted, plan)
				if err != nil {
					t.Fatal(err)
				}
				want := []int64{2500, 2500}
				if side == "seller" {
					want = []int64{2500, 100000, 2500}
				}
				if len(outputs) != len(want) {
					t.Fatal("wrong number of penalty or principal outputs", len(outputs))
				}
				for i, out := range outputs {
					if out.Value != want[i] {
						t.Fatal("wrong penalty or principal", outputs)
					}
				}
				reads := f.reader.reads
				actor.call(t, "command", command, 200, &receipt)
				if receipt.Trade.Revision != accepted.Revision || f.reader.reads != reads {
					t.Fatal("exact replay changed receipt or repeated observation")
				}
				actor.call(t, "command", tradeSigned(actor, f.trade, "cancel_early", payload), 409, nil)
				if f.reader.reads != reads {
					t.Fatal("stale cancellation repeated an input observation")
				}
				actor.call(t, "command", tradeSigned(actor, accepted, "cancel_early", payload), 409, nil)
				peer.call(t, "command", tradeSigned(peer, accepted, "funding", market.TradePayload{Generation: d.Generation, Operation: strings.Repeat("1", 64), Locks: d.Locks}), 409, nil)
				peerRole := market.Role(accepted, peer.actor)
				selectCoins(peerRole)
				own := earlyProposal(t, f, accepted, peer.actor)
				peer.call(t, "command", tradeSigned(peer, accepted, "return_cancelled", market.TradePayload{Generation: d.Generation, Locks: d.Locks, Payout: &own}), 200, &receipt)
				got, _ = market.ReadDetails(receipt.Trade)
				plan, err = market.EarlyReturnPlan(receipt.Trade, got, peer.actor)
				if err != nil {
					t.Fatal(err)
				}
				if err = market.ValidatePayout(receipt.Trade, plan, got.EarlyCancellation.Returns[peer.actor].Payout, f.authority.CheckpointScript, d.Arbiter); err != nil {
					t.Fatal(err)
				}
				outputs, _ = market.PayoutOutputs(receipt.Trade, plan)
				amount := int64(5000)
				if peerRole == "seller" {
					amount += 100000
				}
				if len(outputs) != 1 || outputs[0].Value != amount || len(got.Locks) != market.EscrowLockCount || len(got.EarlyCancellation.Returns) != 2 {
					t.Fatal("peer return lost funds or original locks")
				}
				// Completion is never inferred from an accepted cancellation command.
				actor.call(t, "command", completionSigned(t, actor, receipt.Trade, strings.Repeat("2", 64)), 409, nil)
			})
		}
	}
}

func TestReadinessRequiresTheFullSellerContribution(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		t.Run(role, func(t *testing.T) {
			t.Parallel()
			f := fundedCancellation(t, role, "matched")
			d, err := market.ReadDetails(f.trade)
			if err != nil || !d.MakerBondPaired || len(d.Locks) != market.EscrowLockCount {
				t.Fatal("expected paired outputs", err)
			}
			seller := 0
			if role == "buyer" {
				seller = 1
			}
			if d.Locks[seller].Value != 105000 || d.Locks[1-seller].Value != 5000 {
				t.Fatal("principal is not in the seller output")
			}
			approval := tradeSigned(f.buyer, f.trade, "payout", market.TradePayload{Generation: d.Generation, Locks: d.Locks, Payout: &f.release, Refresh: f.refresh})
			// Seeing only a deposit at the correct outpoint must never open the payment window.
			f.reader.coins[seller].Amount = 5000
			f.buyer.call(t, "command", approval, 409, nil)
			current, err := market.ReadDetails(f.current())
			if err != nil || current.PaymentReadyAt != 0 || current.Payout != nil {
				t.Fatal("partial funding opened payment", err)
			}
			f.reader.coins[seller].Amount = 105000
			var receipt wire.Receipt
			f.buyer.call(t, "command", approval, 200, &receipt)
			secured, err := market.ReadDetails(receipt.Trade)
			if err != nil || receipt.Trade.State != "funded" || !slices.Equal(secured.Locks, d.Locks) || secured.PaymentReadyAt == 0 {
				t.Fatal("missing exact payment authority", err)
			}
			before := f.reader.reads
			f.buyer.call(t, "command", approval, 200, nil)
			if f.reader.reads != before {
				t.Fatal("readiness receipt repeated Ark observation")
			}
		})
	}
}

func TestEarlyCancellationCompetingActorsSignOnlyOneOutcome(t *testing.T) {
	f := fundedCancellation(t, "seller", "matched")
	d, _ := market.ReadDetails(f.trade)
	type attempt struct {
		command wire.TradeCommand
		next    wire.Trade
		plan    market.TradeDetails
		payout  market.Submission
		actor   string
	}
	attempts := []attempt{}
	for _, person := range []*browser{f.buyer, f.seller} {
		payout := earlyProposal(t, f, f.trade, person.actor)
		consent := tradeSigned(person, f.trade, "cancel_early", market.TradePayload{Generation: d.Generation, PreviousState: "matched", Locks: d.Locks, Payout: &payout})
		next, copy := f.trade, d
		next.State = "refunding"
		copy.Outcome = "early_refund"
		copy.EarlyCancellation = &market.EarlyCancellation{Consent: consent, Returns: map[string]market.EarlyReturn{person.actor: {Consent: consent, Payout: payout}}}
		plan, err := market.EarlyReturnPlan(next, copy, person.actor)
		if err != nil {
			t.Fatal(err)
		}
		market.PutDetails(&next, copy)
		attempts = append(attempts, attempt{consent.Command, next, plan, payout, person.actor})
	}
	var wg sync.WaitGroup
	var shares atomic.Int32
	start := make(chan struct{})
	codes := make(chan int, 2)
	failures := make(chan error, 2)
	for _, job := range attempts {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			out, err := f.db.ApplyTrade(context.Background(), job.command, job.next, nil, time.Time{}, nil, func(next *market.TradeDetails) error {
				payout, err := f.authority.ReturnEarly(context.Background(), job.next, job.plan, job.payout)
				if err == nil {
					shares.Add(1)
					leg := next.EarlyCancellation.Returns[job.actor]
					leg.Payout = payout
					next.EarlyCancellation.Returns[job.actor] = leg
				}
				return err
			})
			codes <- out.Status
			failures <- err
		}()
	}
	close(start)
	wg.Wait()
	close(codes)
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal(err)
		}
	}
	got := []int{}
	for code := range codes {
		got = append(got, code)
	}
	sort.Ints(got)
	if !slices.Equal(got, []int{200, 409}) || shares.Load() != 1 {
		t.Fatal("competing cancellation authority", got, shares.Load())
	}
}

func TestIndependentReturnStandingDoesNotWaitForOfflinePeer(t *testing.T) {
	for _, maker := range []string{"buyer", "seller"} {
		t.Run(maker, func(t *testing.T) {
			t.Parallel()
			f := fundedCancellation(t, maker, "matched")
			actor, peer := f.buyer, f.seller
			if maker == "buyer" {
				actor, peer = peer, actor
			}
			d, _ := market.ReadDetails(f.trade)
			payout := earlyProposal(t, f, f.trade, actor.actor)
			coins := slices.Clone(f.reader.coins)
			f.reader.coins = nil
			for i, lock := range d.Locks {
				if market.LockOwner(f.trade, lock.Role) == market.Role(f.trade, actor.actor) {
					f.reader.coins = append(f.reader.coins, coins[i])
				}
			}
			var receipt wire.Receipt
			for _, person := range []*browser{actor, peer} {
				person.seedStandingParticipation(t, f.trade, 1)
			}
			actor.call(t, "command", tradeSigned(actor, f.trade, "cancel_early", market.TradePayload{Generation: d.Generation, PreviousState: "matched", Locks: d.Locks, Payout: &payout}), 200, &receipt)
			current := receipt.Trade
			ctx := context.Background()
			checkReturnStanding(t, f, current, actor, peer, false)
			// Model the committed result of complete's independent Ark observation.
			// The browser regression exercises the actual SDK/indexer completion.
			d, _ = market.ReadDetails(current)
			leg := d.EarlyCancellation.Returns[actor.actor]
			tx, _ := market.ParsePSBT(leg.Payout.SignedArkTx)
			leg.Observed = tx.UnsignedTx.TxHash().String()
			d.EarlyCancellation.Returns[actor.actor] = leg
			market.PutDetails(&current, d)
			observed := completionSigned(t, actor, current, leg.Observed)
			// A completion can be reported by another device. Its operation
			// selects the pending leg, even with a different command ID.
			other := strings.Repeat("ab", 32)
			for _, operation := range []string{leg.Observed, other} {
				job := completionSigned(t, actor, current, operation)
				if _, err := f.db.Pool.Exec(ctx, `INSERT INTO arket_v1.pending_observations
 (actor,command_id,trade_id,revision,operation,signed,account,recovery_id,expires_at)
 VALUES ($1,$2,$3,$4,$5,$6,$1,$2,now()+interval '1 minute')`,
					actor.actor, job.Command.CommandId, current.Id, current.Revision, operation, job); err != nil {
					t.Fatal(err)
				}
			}
			applied, err := f.db.ApplyTrade(ctx, observed.Command, current, nil, time.Time{}, nil)
			if err != nil || applied.Status != 200 || json.Unmarshal(applied.Body, &receipt) != nil {
				t.Fatalf("commit independent return observation: %v, status %d", err, applied.Status)
			}
			var remaining []string
			if err := f.db.Pool.QueryRow(ctx, `SELECT array_agg(operation) FROM arket_v1.pending_observations WHERE trade_id=$1`,
				current.Id).Scan(&remaining); err != nil || !slices.Equal(remaining, []string{other}) {
				t.Fatal("completion must retire only its exact pending return", remaining, err)
			}
			current = receipt.Trade
			checkReturnStanding(t, f, current, actor, peer, true)
			unchanged := f.current()
			got, _ := market.ReadDetails(unchanged)
			if unchanged.State != "refunding" || len(got.Locks) != market.EscrowLockCount || len(got.EarlyCancellation.Returns) != 1 {
				t.Fatal("standing must preserve the original contributions and pending peer return")
			}
			for _, person := range []*browser{actor, peer} {
				for _, history := range []bool{false, true} {
					page, err := f.db.Snapshot(ctx, []string{person.actor}, false, "", history, "")
					want := 0
					if (person == actor) == history {
						want = 1
					}
					if err != nil || len(page.Trades) != want {
						t.Fatalf("participant history=%t confirmed=%t: %v; got %d rows, want %d", history, person == actor, err, len(page.Trades), want)
					}
					if want == 1 && page.Trades[0].Details == nil {
						t.Fatal("unfinished independent returns must retain their exact details")
					}
				}
			}
		})
	}
}

func TestEarlyCancellationRejectsReadinessAndPendingContributions(t *testing.T) {
	f := fundedCancellationFixture(t, "seller", "matched", "", false, false)
	d, _ := market.ReadDetails(f.trade)
	payout := earlyProposal(t, f, f.trade, f.seller.actor)
	payload := market.TradePayload{Generation: d.Generation, PreviousState: "matched", Locks: d.Locks, Payout: &payout}
	f.buyer.call(t, "command", tradeSigned(f.buyer, f.trade, "cancel_early", payload), 409, nil)
	for _, kind := range []string{"funding", "pairing", "payout", "funded"} {
		changed := d
		state := f.trade.State
		switch kind {
		case "funding":
			changed.Funding = map[string]market.Funding{f.buyer.actor: {Operation: strings.Repeat("3", 64)}}
		case "pairing":
			changed.Outcome = "pairing"
		case "payout":
			changed.Payout = &payout
		case "funded":
			state = "funded"
			changed.PaymentReadyAt = 1
		}
		trade := f.trade
		trade.State = state
		market.PutDetails(&trade, changed)
		if _, err := f.db.Pool.Exec(context.Background(), `UPDATE arket_v1.trades SET state=$2,details=$3 WHERE id=$1`, trade.Id, state, trade.Details); err != nil {
			t.Fatal(err)
		}
		f.seller.call(t, "command", tradeSigned(f.seller, trade, "cancel_early", payload), 409, nil)
	}
	// Commit rechecks eligibility under the row lock, before creating a share.
	called := false
	next := f.trade
	next.State = "refunding"
	out, err := f.db.ApplyTrade(context.Background(), tradeSigned(f.seller, f.trade, "cancel_early", payload).Command, next, nil, time.Time{}, nil, func(*market.TradeDetails) error { called = true; return nil })
	if err != nil || out.Status != 409 || called {
		t.Fatal("locked cancellation guard failed", out.Status, err, called)
	}
}

type resumeOnlyIdentity struct{ identity.Identity }

func (resumeOnlyIdentity) SignTransaction(context.Context, string, map[string]string) (string, error) {
	return "", errors.New("resume must reuse the saved proof and forfeits")
}

func TestSweptTimeoutBatchAfterAutomaticBuyerPairing(t *testing.T) {
	// The SDK signed a batch spending only the seller's bond and principal.
	// Moving the buyer's deposit changes neither that input nor its return.
	f := fundedCancellationFixture(t, "buyer", "matched", "seller", false, true)
	trade := f.current()
	d, err := market.ReadDetails(trade)
	if err != nil {
		t.Fatal(err)
	}
	d.DirectFunding.AutoPairBuyer = true
	d.OfflinePairing = &market.OfflinePairing{LimitSats: "0", Operation: d.Locks[0].Txid}
	pair := signFixtureTrade(f.buyer, trade, "pair_bond", market.TradePayload{Generation: d.Generation})
	d.PairingConsent = &pair
	terms := market.TradePayload{
		Generation: d.Generation, Policy: trade.PolicyId, Economics: trade.Economics,
		DirectFunding: &d.DirectFunding, LatestMatchAt: d.LatestMatchAt, Currency: trade.FiatCurrency,
		Principal: trade.PrincipalSats, Fiat: trade.FiatMinor, Person: &d.Maker, MakerRole: "buyer", MinimumFiat: d.MinimumFiat,
	}
	d.MakerConsent = signFixtureTrade(f.buyer, trade, "draft", terms)
	terms.Person, terms.MakerRole, terms.MinimumFiat = d.Taker, "", ""
	match := signFixtureTrade(f.seller, trade, "match", terms)
	d.TakerConsent = &match
	if !market.CanCloseMakerTimeout(trade, d, f.seller.actor, d.FundingDeadline) {
		t.Fatal("delegated buyer deposit lost the seller's deadline")
	}
	claim := signFixtureTrade(f.seller, trade, "cancel_early", market.TradePayload{
		Generation: d.Generation, Locks: d.Locks, PreviousState: "matched", Refresh: f.refresh, MakerTimeout: true,
	})
	openCancellation(&trade, &d, claim, true)
	plan, err := market.EarlyReturnPlan(trade, d, f.seller.actor)
	if err != nil || !slices.Equal(plan.Locks, d.Locks[1:]) || plan.Locks[0].Value <= market.Bond(trade, "taker_bond") {
		t.Fatal("batch must include exactly the seller's principal and deposit", err)
	}
	validate := func(plan market.TradeDetails, actor string) error {
		return market.ValidateDisputeRefresh(trade, plan, plan.Locks, actor, *f.refresh)
	}
	if err := validate(plan, f.seller.actor); err != nil {
		t.Fatal(err)
	}
	if validate(plan, f.buyer.actor) == nil {
		t.Fatal("maker could claim a timeout batch")
	}
	plan.OfflinePairing = nil
	if validate(plan, f.seller.actor) == nil {
		t.Fatal("ordinary paired escrow admitted a timeout batch")
	}
}

func TestSweptTimeoutRestoresOnlyTaker(t *testing.T) {
	for _, scenario := range []string{"buyer", "seller", "seller after an approved return"} {
		t.Run(scenario, func(t *testing.T) {
			role, _, afterApproval := strings.Cut(scenario, " ")
			t.Parallel()
			ctx := t.Context()
			other := "seller"
			if role == "seller" {
				other = "buyer"
			}
			f := fundedCancellationFixture(t, role, "matched", other, false, false)
			maker, taker := f.buyer, f.seller
			if role == "seller" {
				maker, taker = taker, maker
			}
			trade := f.current()
			d, err := market.ReadDetails(trade)
			if err != nil {
				t.Fatal(err)
			}
			// Preserve the SDK fixture's escrow keys and sign the original offer
			// and acceptance with the two HTTP actors used in this test.
			terms := market.TradePayload{
				Generation: d.Generation, Policy: trade.PolicyId, Economics: trade.Economics,
				DirectFunding: &d.DirectFunding, LatestMatchAt: d.LatestMatchAt, Currency: trade.FiatCurrency,
				Principal: trade.PrincipalSats, Fiat: trade.FiatMinor, Person: &d.Maker, MakerRole: role, MinimumFiat: d.MinimumFiat,
			}
			d.MakerConsent = signFixtureTrade(maker, trade, "draft", terms)
			terms.Person, terms.MakerRole, terms.MinimumFiat = d.Taker, "", ""
			accepted := signFixtureTrade(taker, trade, "match", terms)
			d.TakerConsent = &accepted
			market.PutDetails(&trade, d)
			if _, err = f.db.Pool.Exec(ctx, "UPDATE arket_v1.trades SET details=$2 WHERE id=$1", trade.Id, trade.Details); err != nil {
				t.Fatal(err)
			}
			if market.CanCloseMakerTimeout(trade, d, taker.actor, d.FundingDeadline-1) || !market.CanCloseMakerTimeout(trade, d, taker.actor, d.FundingDeadline) {
				t.Fatal("unexpected maker funding deadline")
			}
			// Only the taker's output is available from the operator.
			f.reader.filterPoints = true
			f.reader.coins = f.reader.coins[1:]
			p := market.TradePayload{Generation: d.Generation, Locks: d.Locks, PreviousState: "matched", Refresh: f.refresh, MakerTimeout: true}
			taker.call(t, "command", tradeSigned(taker, trade, "cancel_early", p), 409, nil)
			f.reader.coins[0].Swept = true
			maker.call(t, "command", tradeSigned(maker, trade, "cancel_early", p), 409, nil)
			p.MakerTimeout = false
			taker.call(t, "command", tradeSigned(taker, trade, "cancel_early", p), 409, nil)
			p.MakerTimeout = true
			var receipt wire.Receipt
			claim := tradeSigned(taker, trade, "cancel_early", p)
			taker.call(t, "command", claim, 200, &receipt)
			closed, err := market.ReadDetails(receipt.Trade)
			if err != nil || closed.EarlyCancellation == nil || closed.EarlyCancellation.Penalty == nil || !closed.EarlyCancellation.Returns[taker.actor].Batch {
				t.Fatal("missing independent timeout claim", err)
			}
			penalty := *closed.EarlyCancellation.Penalty
			if afterApproval {
				// Exercise the switch independently of sweep detection. Start
				// with a saved timeout and the same pending maker penalty.
				open := p
				payout := earlyProposal(t, f, receipt.Trade, taker.actor)
				open.Refresh, open.Payout = nil, &payout
				original := signFixtureTrade(taker, trade, "cancel_early", open)
				original.Recovery = nil
				prior := trade
				rev, _ := market.Decimal(trade.Revision)
				prior.Revision = strconv.FormatInt(rev-1, 10)
				terms.TimeoutReturn = &market.TimeoutReturnApproval{ID: original.Command.CommandId, Signature: original.Signature}
				terms.Payout, terms.Locks = &payout, d.Locks[1:]
				match := signFixtureTrade(taker, prior, "match", terms)
				match.Recovery = nil
				closed.TakerConsent = &match
				closed.EarlyCancellation.Consent = original
				save := func(swept bool) {
					t.Helper()
					closed.EarlyCancellation.Returns[taker.actor] = market.EarlyReturn{Automatic: true, Consent: original, Payout: payout, Swept: swept}
					market.PutDetails(&receipt.Trade, closed)
					if _, err := f.db.Pool.Exec(ctx, "UPDATE arket_v1.trades SET details=$2 WHERE id=$1", trade.Id, receipt.Trade.Details); err != nil {
						t.Fatal(err)
					}
				}
				p.MakerTimeout, p.PreviousState = false, "refunding"
				save(false)
				taker.call(t, "command", tradeSigned(taker, receipt.Trade, "return_cancelled", p), 409, nil)
				save(true)
				f.reader.coins[0].Swept = false
				taker.call(t, "command", tradeSigned(taker, receipt.Trade, "return_cancelled", p), 409, nil)
				f.reader.coins[0].Swept = true
				taker.call(t, "command", tradeSigned(taker, receipt.Trade, "return_cancelled", p), 200, &receipt)
				closed, err = market.ReadDetails(receipt.Trade)
				if err != nil || !closed.EarlyCancellation.Returns[taker.actor].Batch || *closed.EarlyCancellation.Penalty != penalty {
					t.Fatal("batch replaced the independent maker penalty", err)
				}
			}
			plan, err := market.EarlyReturnPlan(receipt.Trade, closed, taker.actor)
			if err != nil || len(plan.Locks) != 1 || plan.Locks[0] != d.Locks[1] || plan.Released != nil {
				t.Fatal("batch claimed more than the taker's input", err)
			}
			dest, err := market.AddressScript(d.Taker.Address, d.Operator)
			if err != nil {
				t.Fatal(err)
			}
			mock := &mockDisputeRefresher{reader: f.reader, locks: []market.Lock{{Script: hex.EncodeToString(dest), Value: d.Locks[1].Value}}, commitmentTxid: strings.Repeat("ab", 32), leafTxid: strings.Repeat("cd", 32)}
			api := taker.api
			api.Offchain = mock
			for range 2 {
				api.advanceDueEscrows(ctx, "")
				api.WaitDisputeRenewals()
			}
			current := f.current()
			final, err := market.ReadDetails(current)
			if err != nil || current.State != "refunding" || mock.calls != 1 || final.EarlyCancellation.Returns[taker.actor].Observed != mock.leafTxid || len(final.EarlyCancellation.Returns) != 1 || *final.EarlyCancellation.Penalty != penalty {
				t.Fatal("batch did not return only the taker's contribution", err)
			}
			raw, _ := json.Marshal(current)
			cmd := walletfixture.Command(t.Context(), `import fs from 'node:fs';import {verifyEarlyCancellation} from './web/src/trade/model.ts';verifyEarlyCancellation(JSON.parse(fs.readFileSync(0,'utf8')));`)
			cmd.Stdin = strings.NewReader(string(raw))
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("wallet refused the recorded batch: %v %s", err, out)
			}
		})
	}
}

func TestSweptIndependentReturnResumesRegisteredBatch(t *testing.T) {
	f := fundedCancellationFixture(t, "buyer", "matched", "seller", false, true)
	f.reader.filterPoints = true
	f.seller.seedStandingParticipation(t, f.trade, 1)
	f.buyer.seedStandingParticipation(t, f.trade, 1)
	d, _ := market.ReadDetails(f.trade)
	payout := earlyProposal(t, f, f.trade, f.buyer.actor)
	var receipt wire.Receipt
	f.buyer.call(t, "command", tradeSigned(f.buyer, f.trade, "cancel_early", market.TradePayload{Generation: d.Generation, PreviousState: "matched", Locks: d.Locks, Payout: &payout}), 200, &receipt)
	for i := range f.reader.coins {
		if f.reader.coins[i].Txid != d.Locks[0].Txid {
			f.reader.coins[i].Swept = true
		}
	}
	approval := tradeSigned(f.seller, receipt.Trade, "return_cancelled", market.TradePayload{Generation: d.Generation, Locks: d.Locks, Refresh: f.refresh})
	f.seller.call(t, "command", approval, 200, &receipt)
	accepted, _ := market.ReadDetails(receipt.Trade)
	plan, err := market.EarlyReturnPlan(receipt.Trade, accepted, f.seller.actor)
	if err != nil || plan.Released != nil {
		t.Fatal("batch must exclusively reserve this return", err)
	}
	outputs, err := market.PayoutOutputs(receipt.Trade, plan)
	if err != nil || len(plan.Locks) != 1 || len(outputs) != 1 || outputs[0].Value != 105000 {
		t.Fatal("the independent return must restore the seller's entire contribution", err)
	}
	mock := &mockDisputeRefresher{reader: f.reader, locks: []market.Lock{{Script: hex.EncodeToString(outputs[0].PkScript), Value: outputs[0].Value}}, stopAfterRegistration: true, commitmentTxid: strings.Repeat("ab", 32), leafTxid: strings.Repeat("cd", 32)}
	api := f.seller.api
	api.Offchain = mock
	// The peer cannot run this batch. The owner starts it then goes offline.
	request := map[string]any{"id": f.trade.Id, "withdrawal_progress": true}
	f.buyer.call(t, "trade", request, 200, nil)
	api.WaitDisputeRenewals()
	if mock.calls != 0 {
		t.Fatal("peer started another trader's return")
	}
	f.seller.call(t, "trade", request, 200, nil)
	api.WaitDisputeRenewals()
	api.TradeAuthority.Identity = resumeOnlyIdentity{api.TradeAuthority.Identity}
	api.advanceDueEscrows(t.Context(), "")
	api.WaitDisputeRenewals()
	if ids, err := f.db.DueEscrows(t.Context(), "", time.Now().Unix()); err != nil || len(ids) != 0 {
		t.Fatalf("monitor selected an observed return or an unsigned peer leg: %v %v", ids, err)
	}
	final, _ := market.ReadDetails(f.current())
	if mock.calls != 1 || mock.resumes != 1 || final.EarlyCancellation.Returns[f.seller.actor].Observed != mock.leafTxid || final.EarlyCancellation.Returns[f.buyer.actor].Observed != "" {
		t.Fatal("independent return did not reconcile just its own batch", mock.calls, mock.resumes)
	}
	ctx := t.Context()
	var recorded bool
	if err := f.db.Pool.QueryRow(ctx, "SELECT outcome IS NOT NULL FROM arket_v1.standing_window_trades WHERE trade_id=$1 AND actor=$2", f.trade.Id, f.seller.actor).Scan(&recorded); err != nil || !recorded {
		t.Fatal("missing standing at batch commit", err)
	}
	// Simulate a batch recorded before independent standing was applied.
	if _, err := f.db.Pool.Exec(ctx, "UPDATE arket_v1.standing_window_trades SET outcome=NULL WHERE trade_id=$1 AND actor=$2", f.trade.Id, f.seller.actor); err != nil {
		t.Fatal(err)
	}
	current := f.current()
	if current.State != "refunding" {
		t.Fatalf("expected refunding while buyer has no observation, got %s", current.State)
	}
	for _, trader := range []struct {
		name string
		b    *browser
		want bool
	}{{"buyer", f.buyer, false}, {"seller", f.seller, true}} {
		status, err := f.db.StandingStatus(t.Context(), current.Id, trader.b.actor, trader.b.standingWindowKey())
		if err != nil || status == nil {
			t.Fatalf("cannot read %s standing (%v)", trader.name, err)
		}
		t.Logf("trade=%s, %s return observed=%t, standing ready=%t, count=%d", current.State, trader.name, final.EarlyCancellation.Returns[trader.b.actor].Observed != "", status.Ready, status.Count)
		if status.Ready != trader.want || status.Count != 1 {
			t.Errorf("%s standing ready=%t, expected %t with unchanged count 1", trader.name, status.Ready, trader.want)
		}
	}

	checkReturnStanding(t, f, current, f.seller, f.buyer, true)
}

func checkReturnStanding(t *testing.T, f cancellationFixture, current wire.Trade, actor, peer *browser, observed bool) {
	t.Helper()
	ctx := t.Context()
	var signs atomic.Int32
	sign := func(count int, blinded []byte) ([]byte, error) {
		if count != 1 || len(blinded) != 1 {
			t.Error("independent return changed the replacement count or request")
		}
		signs.Add(1)
		return []byte{1}, nil
	}
	command := func(person *browser) wire.SignedTradeCommand {
		return tradeSigned(person, current, "standing", map[string]any{"count": 1, "blinded": "01", "standing": person.standingPresentation(current.Id, "close", nil)})
	}
	claim := func(signed wire.SignedTradeCommand) (store.Result, error) {
		p, err := market.DecodeTradePayload(signed.Command.Payload)
		if err != nil || p.Standing == nil || signed.Recovery == nil {
			t.Fatal("missing standing claim or its recovery")
		}
		proof, err := market.OpenStandingWindowProof(*p.Standing, actor.api.Service.secret, signed.Command.TradeId, signed.Command.Actor)
		if err != nil {
			return store.Result{}, err
		}
		return f.db.Standing(ctx, signed.Command, proof, *signed.Recovery, sign)
	}

	if !observed {
		if result, err := claim(command(actor)); err != nil || result.Status != 409 || signs.Load() != 0 {
			t.Fatalf("an accepted but unobserved return cannot restore standing: %v %+v", err, result)
		}
		return
	}
	if result, err := claim(command(peer)); err != nil || result.Status != 409 || signs.Load() != 0 {
		t.Fatalf("the offline peer still owes its own return: %v %+v", err, result)
	}
	approved := command(actor)
	result, err := claim(approved)
	if err != nil || result.Status != 200 || signs.Load() != 1 {
		t.Fatalf("confirmed return must restore its owner's standing: %v %+v", err, result)
	}
	if duplicate, err := claim(command(actor)); err != nil || duplicate.Status != 409 || signs.Load() != 1 {
		t.Fatalf("a second command must not issue another pass: %v %+v", err, duplicate)
	}

	if replay, err := claim(approved); err != nil || replay.Status != 200 || string(replay.Body) != string(result.Body) || signs.Load() != 1 {
		t.Fatal("replay changed the receipt or issued a second pass")
	}
	if _, err := f.db.Pool.Exec(ctx, `UPDATE arket_v1.trades SET revision=revision+1 WHERE id=$1`, current.Id); err != nil {
		t.Fatal(err)
	}
	if replay, err := claim(approved); err != nil || replay.Status != 200 || string(replay.Body) != string(result.Body) || signs.Load() != 1 {
		t.Fatalf("lost reply must recover the exact receipt after later peer updates: %v %+v", err, replay)
	}
}

func TestSweptLosingTakeResumesRegisteredBatch(t *testing.T) {
	api, _, taker, listed, _, reader := listedOffer(t, "buyer", &wire.DirectFundingTerms{FundingWindow: market.DefaultFundingWindow})
	p := taker.fundFixtureTake(t, listed, reader, listed.FiatMinor, nil, true)
	refresh := p.Refresh
	p.Refresh = nil
	signed := taker.prepareFixtureTake(t, listed, p)
	for i := range reader.coins {
		if reader.coins[i].Txid == p.Operation {
			reader.coins[i].Swept = true
		}
	}
	taker.call(t, "command", signed, 409, nil)
	request := map[string]any{"phase": "return", "signed": signed}
	result := taker.invoke("take", request)
	if result.Status != 409 || !strings.Contains(result.Payload, "take_batch_required") {
		t.Fatal(result)
	}
	proof, err := market.ParsePSBT(refresh.Proof)
	if err != nil {
		t.Fatal(err)
	}
	output := proof.UnsignedTx.TxOut[0]
	mock := &mockDisputeRefresher{reader: reader, locks: []market.Lock{{Script: hex.EncodeToString(output.PkScript), Value: output.Value}}, lateRegistrationReply: true, stopAfterRegistration: true, commitmentTxid: strings.Repeat("ab", 32), leafTxid: strings.Repeat("cd", 32)}
	api.Offchain = mock
	request["refresh"] = refresh
	result = taker.invoke("take", request)
	if result.Status != 409 || !strings.Contains(result.Payload, "take_batch_pending") {
		t.Fatal(result)
	}
	api.WaitDisputeRenewals()
	// Model a provider revising its sweep classification after registration.
	// The return reservation and exact unspent outpoints still hold.
	for i := range reader.coins {
		reader.coins[i].Swept = false
	}
	delete(request, "refresh")
	for range 2 {
		var reply map[string]string
		taker.call(t, "take", request, 200, &reply)
		if reply["returned"] != mock.leafTxid || reply["commitment"] != mock.commitmentTxid {
			t.Fatal(reply)
		}
	}
	if mock.calls != 1 || mock.resumes != 1 {
		t.Fatal("duplicate take batch", mock.calls, mock.resumes)
	}
	current, err := api.Store.PublicTrade(t.Context(), listed.Id)
	if err != nil || current.Revision != listed.Revision || current.Taker != nil {
		t.Fatal("return changed the offer", err)
	}
}
