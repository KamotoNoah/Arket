package httpapi

import (
	"encoding/hex"
	"testing"

	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
)

func TestOutbidTakeReturn(t *testing.T) {
	ctx := t.Context()
	operator, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	api, _, loser, winner, listed, reader := fundedBuyerListing(t, &wire.WalletNetwork{Signer: "02" + operator.PublicKey})
	p := loser.fundFixtureTake(t, listed, reader, "12346", nil)
	p.ReturnIfOutbid = true
	lost := loser.prepareFixtureTake(t, listed, p)
	var receipt wire.Receipt
	saved := func() *store.TakeReturn {
		t.Helper()
		ret, err := api.Store.SavedTakeReturn(ctx, lost.Command, p.Operation, api.TradeAuthority.PublicKey)
		if err != nil {
			t.Fatal(err)
		}
		return ret
	}
	tick := func() error {
		t.Helper()
		if ok, err := api.Store.WakePendingObservation(ctx, p.Operation); err != nil || !ok {
			t.Fatal("missing outbid take observation", err)
		}
		worked, err := api.checkPendingObservation(ctx)
		if !worked {
			t.Fatal("did not check outbid take", err)
		}
		return err
	}
	refund, err := market.ParsePSBT(p.Payout.SignedArkTx)
	if err != nil {
		t.Fatal(err)
	}
	id := refund.UnsignedTx.TxID()
	transport := &interruptedPairing{operator: operator, index: reader, operation: id, indexLag: true}
	api.Offchain = transport
	// An old observer can still be checking the take when the winner commits.
	// A stale failure late in that pass must not discard the new return.
	worked, err := api.Store.ObservePending(ctx, api.TradeAuthority.PublicKey, func(job store.PendingObservation) (bool, error) {
		if job.OtherWinner || job.Operation != p.Operation {
			t.Fatal("did not claim the original pending take")
		}
		win := winner.prepareFixtureTake(t, listed, winner.fundFixtureTake(t, listed, reader, "18000", nil))
		winner.call(t, "command", win, 200, &receipt)
		// Until the exact contribution is visible a different winner alone
		// cannot authorize a spend.
		coins := reader.coins
		reader.coins = coins[:1]
		if err := tick(); err != nil || saved() != nil || transport.lookups != 0 {
			t.Fatal("acted without the contribution", err)
		}
		reader.coins = coins
		if err := tick(); err == nil || transport.lookups != 1 || transport.submits != 0 {
			t.Fatal("missing first pending lookup", err)
		}
		return true, nil
	})
	if err != nil || !worked {
		t.Fatal("could not finish stale observation", err)
	}
	ret := saved()
	if ret == nil || !ret.Automatic || ret.Observed || ret.Preparation != nil {
		t.Fatal("missing exact automatic return")
	}
	var durable bool
	if err := api.Store.Pool.QueryRow(ctx, `SELECT expires_at='infinity' FROM arket_v1.pending_observations WHERE actor=$1 AND operation=$2`, loser.actor, p.Operation).Scan(&durable); err != nil || !durable {
		t.Fatal("approved return can expire with its quote", err)
	}
	// A stale initiating wallet must never get a concurrent dispatch grant.
	var failure wire.Failure
	loser.call(t, "take", wire.TakeRequest{Phase: "return", Signed: lost}, 409, &failure)
	if failure.Code != "take_return_pending" {
		t.Fatalf("unexpected refusal %q", failure.Code)
	}
	var state wire.TakeStatus
	loser.call(t, "take", takeStatusRequest(lost), 200, &state)
	if state.State != "return_authorized" || !state.OtherWinner || state.Payout != nil || state.Refresh != nil || state.Batch != nil {
		t.Fatal("unexpected dispatch authority")
	}
	transport.approval = ret.Submission
	api.Ark.Indexer = returnedBondIndexer{reader, ret.SignedArkTx}
	transport.fail = true
	if err := tick(); err == nil || transport.submits != 1 || transport.finalizes != 0 {
		t.Fatal("expected lost submit reply", err)
	}
	transport.fail = false
	if err := tick(); err != nil || transport.submits != 1 || transport.finalizes != 1 || saved().Preparation == nil || saved().Observed {
		t.Fatal("finalization did not resume from the pending payout", err)
	}
	if err := tick(); err != nil || transport.submits != 1 || transport.finalizes != 1 || saved().Observed {
		t.Fatal("acknowledgement is not output observation", err)
	}
	out := refund.UnsignedTx.TxOut[0]
	reader.coins = append(reader.coins, types.Vtxo{Outpoint: types.Outpoint{Txid: id}, Amount: uint64(out.Value), Script: hex.EncodeToString(out.PkScript)})
	if err := tick(); err != nil || !saved().Observed || saved().Preparation != nil || transport.submits != 1 || transport.finalizes != 1 {
		t.Fatal("return was not observed exactly once", err)
	}
	if ok, err := api.Store.WakePendingObservation(ctx, p.Operation); err != nil || ok {
		t.Fatal("completed observation remained queued", err)
	}
	current, err := api.Store.PublicTrade(ctx, listed.Id)
	if err != nil || current.Revision != receipt.Trade.Revision || current.Taker == nil || *current.Taker != winner.actor {
		t.Fatal("losing return changed the winning trade", err)
	}
}

func TestOutbidTakeSweepHandsBackOnlyAfterPendingLookup(t *testing.T) {
	ctx := t.Context()
	api, _, loser, winner, listed, reader := fundedBuyerListing(t, nil)
	p := loser.fundFixtureTake(t, listed, reader, "12346", nil)
	manual := signFixtureTrade(loser, listed, "match", p)
	p.ReturnIfOutbid = true
	lost := loser.prepareFixtureTake(t, listed, p)
	win := winner.prepareFixtureTake(t, listed, winner.fundFixtureTake(t, listed, reader, "18000", nil))
	winner.call(t, "command", win, 200, nil)
	transport := &pendingExecutionTransport{}
	api.Offchain = transport
	reads := reader.reads
	if done, err := api.observeOutbidTake(ctx, store.PendingObservation{Signed: manual, Operation: p.Operation, OtherWinner: true}); err != nil || !done || reader.reads != reads {
		t.Fatal("take without permission reached the provider", err)
	}
	tick := func() error {
		t.Helper()
		if found, err := api.Store.WakePendingObservation(ctx, p.Operation); err != nil || !found {
			t.Fatal("lost automatic return", err)
		}
		worked, err := api.checkPendingObservation(ctx)
		if !worked || transport.submits != 0 || transport.finalizes != 0 {
			t.Fatal("unexpected spend", err)
		}
		return err
	}
	transport.preflightFail = true
	if err := tick(); err == nil {
		t.Fatal("expected interruption before submission")
	}
	transport.preflightFail = false
	for i := range reader.coins {
		if reader.coins[i].Txid == p.Operation {
			reader.coins[i].Swept = true
		}
	}
	transport.otherPending = true
	if err := tick(); err == nil || transport.pendingChecks != 1 {
		t.Fatal("released pending spend for a batch", err)
	}
	request := wire.TakeRequest{Phase: "return", Signed: lost}
	var failure wire.Failure
	loser.call(t, "take", request, 409, &failure)
	if failure.Code != "take_return_pending" {
		t.Fatal("lost exclusive pending return", failure.Code)
	}
	transport.otherPending = false
	if err := tick(); err != nil || transport.pendingChecks != 2 {
		t.Fatal("swept input not handed back", err)
	}
	loser.call(t, "take", request, 409, &failure)
	if failure.Code != "take_batch_required" {
		t.Fatal("wallet cannot request its separately authorized batch", failure.Code)
	}
	var status wire.TakeStatus
	loser.call(t, "take", takeStatusRequest(lost), 200, &status)
	if status.Payout == nil || status.Batch != nil || status.Refresh != nil {
		t.Fatal("wallet not restored as the return owner")
	}
	if found, err := api.Store.WakePendingObservation(ctx, p.Operation); err != nil || found {
		t.Fatal("automatic handoff still active", err)
	}
}
