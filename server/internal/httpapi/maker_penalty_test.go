package httpapi

import (
	"context"
	"encoding/hex"
	"errors"
	"slices"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/client-lib/indexer"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestMakerTimelockRetryIsBounded(t *testing.T) {
	const at = 1800000000
	for _, tc := range []struct{ elapsed, lag, delay int64 }{
		{1, 1, 120}, {1, 210, 210}, {360, 1, 180}, {3600, 1, 300}, {1, 86400, 300},
	} {
		if got := makerTimelockRetry(at+tc.elapsed, at, at-tc.lag); got != at+tc.elapsed+tc.delay {
			t.Fatalf("%+v: got %d", tc, got)
		}
	}
}

func checkExpiredOfferDue(t *testing.T, api *API, trade wire.Trade, want bool) {
	t.Helper()
	due, err := api.Store.DueMakerPenalties(t.Context(), "", api.now())
	if err != nil || slices.Contains(due, trade.Id) != want {
		t.Fatalf("expected automatic return due=%t, got %v: %v", want, due, err)
	}
}

func TestExpiredOfferSweepRequiresOneMakerFollowUp(t *testing.T) {
	api, maker, _, listed, _, reader := listedOffer(t, "seller")
	ctx := t.Context()
	var paused wire.Receipt
	maker.call(t, "command", tradeSigned(maker, listed, "pause", offerGeneration(listed)), 200, &paused)
	terms, err := market.ReadDetails(paused.Trade)
	if err != nil {
		t.Fatal(err)
	}
	api.FixtureOnlyClockOffset = terms.LatestMatchAt + terms.DirectFunding.FundingWindow + 1 - time.Now().Unix()
	checkExpiredOfferDue(t, api, paused.Trade, true)
	reader.coins[0].Swept = true
	reader.coins[0].Amount++
	if api.advanceMakerPenalty(ctx, listed.Id) == nil {
		t.Fatal("accepted a sweep for the wrong deposit")
	}
	checkExpiredOfferDue(t, api, paused.Trade, true)
	reader.coins[0].Amount--
	for range 2 { // Also simulate another monitor holding a stale page.
		if err := api.advanceMakerPenalty(ctx, listed.Id); err != nil {
			t.Fatal(err)
		}
		checkExpiredOfferDue(t, api, paused.Trade, false)
	}
	got, err := api.Store.PublicTrade(ctx, listed.Id)
	if err != nil || got.State != "paused" || *got.Details != *paused.Trade.Details {
		t.Fatal("sweep changed the deposit or its withdrawal terms", err)
	}
	var count int
	if err := api.Store.Pool.QueryRow(ctx, `SELECT count(*) FROM arket_v1.events
		WHERE trade_id=$1 AND actor=$2 AND action='withdraw' AND state='paused'`, listed.Id, terms.Arbiter).Scan(&count); err != nil || count != 1 {
		t.Fatal("expected exactly one wallet follow-up", count, err)
	}
}

type lockedBondTransport struct {
	pendingExecutionTransport
	submitted, checkpoint string
	refusal               error
}

func (f *lockedBondTransport) SubmitTx(_ context.Context, tx string, _ []string) (string, string, []string, error) {
	f.submits++
	f.submitted = tx
	return "", "", nil, f.refusal
}

func (f *lockedBondTransport) FinalizeTx(_ context.Context, operation string, cps []string) error {
	f.finalizes++
	if f.operation != operation || !slices.Equal(cps, []string{f.checkpoint}) {
		return errors.New("replaced the saved return")
	}
	return f.refusal
}

type returnedBondIndexer struct {
	*tradeIndexer
	tx string
}

func (r returnedBondIndexer) GetVirtualTxs(context.Context, []string, ...indexer.PageOption) (*indexer.VirtualTxsResponse, error) {
	return &indexer.VirtualTxsResponse{Txs: []string{r.tx}}, nil
}

func TestExpiredReturnWaitsForArkBlockTime(t *testing.T) {
	api, _, _, listed, _, reader := listedOffer(t, "seller")
	ctx := t.Context()
	terms, err := market.ReadDetails(listed)
	if err != nil {
		t.Fatal(err)
	}
	at := terms.LatestMatchAt + terms.DirectFunding.FundingWindow
	clock := func(now int64) { api.FixtureOnlyClockOffset = now - time.Now().Unix() }
	clock(at + 60)
	locked := status.Errorf(codes.FailedPrecondition, "FORFEIT_CLOSURE_LOCKED (11): closure is CLTV locked, %d > %d (block time)", at, at-180)
	transport := &lockedBondTransport{refusal: locked, checkpoint: "saved checkpoint"}
	api.Offchain = transport
	advance := func() {
		t.Helper()
		if err := api.advanceMakerPenalty(ctx, listed.Id); err != nil {
			t.Fatal(err)
		}
	}
	read := func(state wire.TradeState) (*market.MakerPenalty, string) {
		t.Helper()
		tr, err := api.Store.PublicTrade(ctx, listed.Id)
		if err != nil || tr.State != state || tr.Taker != nil {
			t.Fatal("wrong return state", tr.State, err)
		}
		d, err := market.ReadDetails(tr)
		if err != nil || d.ExpiryReturn == nil || d.ExpiryReturn.At != at || d.ExpiryReturn.Operation != transport.operation ||
			d.ExpiryReturn.Proof != transport.proof || d.ExpiryReturn.ArkTx != transport.submitted || !slices.Equal(d.Locks, terms.Locks) {
			t.Fatal("changed original deposit or authorized transaction", err)
		}
		return d.ExpiryReturn, tr.Revision
	}
	wait := func() (*market.MakerPenalty, string) {
		t.Helper()
		p, rev := read("withdrawing")
		if p.Observed || p.TimelockRetryAt <= api.now() {
			t.Fatal("expected a pending timelock")
		}
		for _, now := range []int64{p.TimelockRetryAt - 1, p.TimelockRetryAt} {
			ids, err := api.Store.DueMakerPenalties(ctx, "", now)
			if err != nil || slices.Contains(ids, listed.Id) != (now == p.TimelockRetryAt) {
				t.Fatalf("wrong scheduling at %d: %v %v", now, ids, err)
			}
		}
		advance() // Even a stale monitor page must observe the saved backoff.
		clock(p.TimelockRetryAt)
		return p, rev
	}
	advance()
	first, rev := wait()
	if first.FinalCheckpoint != "" || transport.submits != 1 || transport.finalizes != 0 {
		t.Fatal("submitted again before block-time retry")
	}
	advance()
	second, nextRev := wait()
	if transport.submits != 2 || rev != nextRev || second.TimelockRetryAt <= first.TimelockRetryAt || first.Operation != second.Operation ||
		first.Proof != second.Proof || first.Checkpoint != second.Checkpoint || first.ArkTx != second.ArkTx {
		t.Fatal("repeat refusal did not reschedule quietly")
	}
	transport.preflightFail = true
	if err := api.advanceMakerPenalty(ctx, listed.Id); err == nil || err.Error() != "fixture network preflight failed" {
		t.Fatal("hid the network preflight failure", err)
	}
	if p, revision := read("withdrawing"); p.TimelockRetryAt != 0 || p.Observed || revision == nextRev || transport.submits != 2 || transport.finalizes != 0 {
		t.Fatal("failed preflight must clear the wait and notify without dispatching")
	}
	transport.preflightFail = false
	// Resume from the checkpoint saved by a successful registration. A stale
	// submission response must not postpone a now-ready finalizer.
	if err := api.Store.SaveMakerPenalty(ctx, listed.Id, second.Operation, transport.checkpoint, false); err != nil {
		t.Fatal(err)
	}
	if err := api.Store.SetMakerTimelockRetry(ctx, listed.Id, second, api.now()+300); err != nil {
		t.Fatal(err)
	}
	advance()
	finalizing, finalRev := wait()
	if finalizing.FinalCheckpoint != transport.checkpoint || transport.submits != 2 || transport.finalizes != 1 {
		t.Fatal("lost or retried the blocked finalization")
	}
	// Exercise the two ways the probe can end without racing a real network
	// deadline against database setup. Shutdown must leave the row untouched.
	stopped, stop := context.WithCancel(ctx)
	stop()
	if err := api.clearMakerWait(stopped, listed.Id, finalizing, stopped.Err()); !errors.Is(err, context.Canceled) {
		t.Fatal("hid probe cancellation", err)
	}
	if p, revision := read("withdrawing"); revision != finalRev || p.TimelockRetryAt != finalizing.TimelockRetryAt {
		t.Fatal("cancellation changed the pending wait")
	}
	expired, cancel := context.WithTimeout(ctx, 0)
	defer cancel()
	if err := api.clearMakerWait(expired, listed.Id, finalizing, expired.Err()); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("hid probe timeout", err)
	}
	if p, revision := read("withdrawing"); revision == finalRev || p.TimelockRetryAt != 0 || p.Observed ||
		p.FinalCheckpoint != finalizing.FinalCheckpoint || transport.submits != 2 || transport.finalizes != 1 {
		t.Fatal("timeout must clear only the wait and retain the exact pending finalization")
	}
	advance()
	wait()
	transport.refusal = status.Error(codes.FailedPrecondition, "another precondition failed")
	if err := api.advanceMakerPenalty(ctx, listed.Id); !errors.Is(err, transport.refusal) {
		t.Fatal("hid an unrelated refusal", err)
	}
	if p, _ := read("withdrawing"); p.TimelockRetryAt != 0 {
		t.Fatal("reported a stale timelock")
	}
	transport.refusal = locked
	advance()
	wait()
	transport.refusal = nil
	advance()
	p, _ := read("withdrawing")
	if p.Observed || p.TimelockRetryAt != 0 || transport.finalizes != 5 {
		t.Fatal("return must wait for independent observation")
	}
	tx, err := market.ParsePSBT(p.ArkTx)
	if err != nil {
		t.Fatal(err)
	}
	out := tx.UnsignedTx.TxOut[0]
	reader.coins = []types.Vtxo{{Outpoint: types.Outpoint{Txid: p.Operation}, Amount: uint64(out.Value), Script: hex.EncodeToString(out.PkScript)}}
	api.Ark.Indexer = returnedBondIndexer{reader, p.ArkTx}
	advance()
	advance()
	if p, _ := read("withdrawn"); !p.Observed || p.TimelockRetryAt != 0 || transport.finalizes != 5 || transport.submits != 2 {
		t.Fatal("failed to observe the original return exactly once")
	}
}
