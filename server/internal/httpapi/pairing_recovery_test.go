package httpapi

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcutil/psbt"
)

type pendingExecutionTransport struct {
	executionTransport
	operation, proof, final string
	err                     error
	otherPending            bool
	lookupErr               error
	pendingChecks           int
}

func (p *pendingExecutionTransport) HasPending(_ context.Context, proof string) (bool, error) {
	p.pendingChecks++
	if proof == "" || proof != p.proof {
		return false, errors.New("unexpected proof")
	}
	return p.otherPending, p.lookupErr
}

func (p *pendingExecutionTransport) PendingOffchainTx(_ context.Context, operation, proof string) (string, []string, error) {
	p.operation, p.proof = operation, proof
	if p.final != "" {
		return p.final, []string{"saved operator signature"}, nil
	}
	return "", nil, p.err
}

func TestOfflineTimeoutRequiresObservedBondSpend(t *testing.T) {
	ctx := t.Context()
	api, _, _, listed, _, reader := listedOffer(t, "seller")
	d, err := market.ReadDetails(listed)
	if err != nil {
		t.Fatal(err)
	}
	// Exercise the shared timed-bond transport with a real signed packet.
	// The market package tests the match authorization and penalty split.
	p, err := api.TradeAuthority.PrepareExpiredReturn(ctx, listed, d, d.LatestMatchAt+d.DirectFunding.FundingWindow)
	if err != nil {
		t.Fatal(err)
	}
	const proof = "original pairing"
	transport := &pendingExecutionTransport{proof: proof, otherPending: true}
	api.Offchain = transport
	if err := api.resolveOfflineTimeout(ctx, proof, p); err != nil || transport.submits != 0 {
		t.Fatal("overtook a pending funding operation", err)
	}
	transport.proof, transport.otherPending, transport.fail = proof, false, true
	if err := api.resolveOfflineTimeout(ctx, proof, p); err == nil || transport.submits != 1 || transport.finalizes != 0 {
		t.Fatal("lost submit response retired funding", err)
	}
	transport.proof, transport.lookupErr = proof, context.DeadlineExceeded
	if err := api.resolveOfflineTimeout(ctx, proof, p); !errors.Is(err, context.DeadlineExceeded) || transport.submits != 1 {
		t.Fatal("an unavailable provider authorized another attempt", err)
	}
	tx, err := market.ParsePSBT(p.ArkTx)
	if err != nil {
		t.Fatal(err)
	}
	out := tx.UnsignedTx.TxOut[0]
	reader.coins = []types.Vtxo{{Outpoint: types.Outpoint{Txid: p.Operation}, Amount: uint64(out.Value), Script: hex.EncodeToString(out.PkScript)}}
	api.Ark.Indexer = returnedBondIndexer{reader, p.ArkTx}
	if err := api.resolveOfflineTimeout(ctx, proof, p); err != (store.OfflinePairingClosed{TimeoutSpend: p.Operation}) || transport.submits != 1 {
		t.Fatal("the indexed bond spend must displace only its own sale", err)
	}
}

func TestOfflinePairingConflictNeedsFinalSpendIntactBondAndEmptyLookup(t *testing.T) {
	id, _, _ := executionPayload(t, 0)
	saved := market.Submission{PendingProof: "both inputs"}
	reader := &tradeIndexer{filterPoints: true}
	for i := range 2 {
		_, raw, _ := executionPayload(t, uint32(i))
		var s market.Submission
		if err := json.Unmarshal([]byte(raw), &s); err != nil {
			t.Fatal(err)
		}
		cp, err := market.ParsePSBT(s.CheckpointTxs[0])
		if err != nil {
			t.Fatal(err)
		}
		cp.Inputs[0].WitnessUtxo = cp.UnsignedTx.TxOut[0]
		point, err := pairingInput(cp)
		if err != nil {
			t.Fatal(err)
		}
		encoded, err := cp.B64Encode()
		if err != nil {
			t.Fatal(err)
		}
		saved.CheckpointTxs = append(saved.CheckpointTxs, encoded)
		reader.coins = append(reader.coins, types.Vtxo{Outpoint: point.Outpoint, Script: point.Script, Amount: point.Amount})
	}
	d := market.TradeDetails{OfflinePairing: &market.OfflinePairing{Operation: id}, Released: &saved}
	transport := &pendingExecutionTransport{proof: saved.PendingProof}
	api := &API{Offchain: transport, Ark: &ark.Observer{Indexer: reader}}
	check := func(want bool) {
		t.Helper()
		if api.sellerPairingConflicted(t.Context(), id, d) != want {
			t.Fatalf("unexpected offline sale conflict, want %v", want)
		}
	}
	bond, sale := &reader.coins[0], &reader.coins[1]
	check(false)
	sale.Spent = true
	check(false)
	sale.SettledBy = id
	check(false)
	sale.SettledBy, _, _ = executionPayload(t, 1)
	bond.Spent = true
	check(false)
	bond.Spent = false
	transport.otherPending = true
	check(false)
	transport.otherPending, transport.lookupErr = false, context.DeadlineExceeded
	check(false)
	transport.lookupErr = nil
	check(true)
	reader.coins = reader.coins[:1]
	check(false)
}

func TestRecoverOrSubmitKeepsCheckpointAuthorityUntilFinalize(t *testing.T) {
	id, raw, _ := executionPayload(t, 0)
	var saved market.Submission
	if err := json.Unmarshal([]byte(raw), &saved); err != nil {
		t.Fatal(err)
	}
	cp, err := market.ParsePSBT(saved.CheckpointTxs[0])
	if err != nil {
		t.Fatal(err)
	}
	cp.Inputs[0].WitnessUtxo = cp.UnsignedTx.TxOut[0]
	unsigned, err := market.UnsignedCheckpoint(cp)
	if err != nil {
		t.Fatal(err)
	}
	share := &psbt.TaprootScriptSpendSig{Signature: []byte{1}}
	cp.Inputs[0].TaprootScriptSpendSig = []*psbt.TaprootScriptSpendSig{share}
	index := &tradeIndexer{filterPoints: true}
	api := &API{Offchain: &executionTransport{}, Ark: &ark.Observer{Indexer: index}}
	resume := func(allowSubmit bool) (string, []string, error) {
		return api.recoverOrSubmit(t.Context(), id, saved.SignedArkTx, "bound proof", []*psbt.Packet{cp}, allowSubmit)
	}
	if _, _, err = resume(true); err == nil {
		t.Fatal("submitted without a pending lookup")
	}
	transport := &pendingExecutionTransport{err: errors.New("lookup interrupted")}
	api.Offchain = transport
	if _, _, err = resume(true); !errors.Is(err, transport.err) || transport.submits != 0 || transport.proof != "bound proof" || transport.operation != id {
		t.Fatal("a failed lookup must preserve the exact operation", err)
	}
	transport.err, transport.final = nil, "pending transaction"
	if tx, cps, err := resume(false); err != nil || tx != transport.final || len(cps) != 1 || cps[0] != "saved operator signature" || transport.submits != 0 {
		t.Fatal("lost reply did not resume the saved registration", err)
	}
	transport.final = ""
	if _, _, err := resume(true); err == nil || transport.submits != 0 {
		t.Fatal("missing inputs must not authorize submission")
	}
	input, err := pairingInput(cp)
	if err != nil {
		t.Fatal(err)
	}
	index.coins = []types.Vtxo{{Outpoint: input.Outpoint, Amount: input.Amount, Script: input.Script, Spent: true}}
	if _, _, err := resume(true); err == nil || transport.submits != 0 {
		t.Fatal("a spent input with no indexed output must not trigger resubmission")
	}
	index.coins[0].Spent = false
	if tx, _, err := resume(false); !errors.Is(err, errPairingNotPending) || tx != "" || transport.submits != 0 {
		t.Fatal("a pre-cutoff observation submitted the maker transaction", err)
	}
	if tx, cps, err := resume(true); err != nil || tx != saved.SignedArkTx || len(cps) != 1 || cps[0] != unsigned || transport.submits != 1 || transport.pendingChecks != 0 {
		t.Fatal("registration must withhold the retained signature", err)
	}
	if sigs := cp.Inputs[0].TaprootScriptSpendSig; len(sigs) != 1 || sigs[0] != share {
		t.Fatal("registration mutated the retained checkpoint")
	}
}

func TestAutomaticReturnOnlyPausesForAnUnspentSweptContribution(t *testing.T) {
	id, raw, _ := executionPayload(t, 0)
	var saved market.Submission
	if err := json.Unmarshal([]byte(raw), &saved); err != nil {
		t.Fatal(err)
	}
	cp, err := market.ParsePSBT(saved.CheckpointTxs[0])
	if err != nil {
		t.Fatal(err)
	}
	cp.Inputs[0].WitnessUtxo = cp.UnsignedTx.TxOut[0]
	saved.CheckpointTxs[0], err = cp.B64Encode()
	if err != nil {
		t.Fatal(err)
	}
	saved.PendingProof = "exact proof"
	input, err := pairingInput(cp)
	if err != nil {
		t.Fatal(err)
	}
	coin := types.Vtxo{Outpoint: input.Outpoint, Amount: input.Amount, Script: input.Script, ExpiresAt: time.Now().Add(-time.Hour)}
	reader := &tradeIndexer{filterPoints: true, coins: []types.Vtxo{coin}}
	transport := &pendingExecutionTransport{}
	api := &API{Offchain: transport, Ark: &ark.Observer{Indexer: reader}}
	check := func(wantSweep bool) {
		t.Helper()
		_, err := api.prepareAutomaticReturn(t.Context(), id, market.TradeDetails{Released: &saved})
		if err == nil || (err == store.ErrAutomaticReturnSwept) != wantSweep || transport.submits != 0 || transport.finalizes != 0 {
			t.Fatalf("expected sweep=%v with no spend: %v", wantSweep, err)
		}
	}
	check(false) // expired by time only
	reader.coins[0].Swept = true
	reader.coins[0].Spent = true
	check(false)
	reader.coins[0].Spent = false
	reader.coins[0].SettledBy = "other spend"
	check(false)
	reader.coins[0].SettledBy = ""
	transport.err = errors.New("unavailable")
	check(false)
	transport.err, transport.final = nil, "pending"
	check(false)
	transport.final, transport.otherPending = "", true
	check(false)
	transport.otherPending, transport.lookupErr = false, errors.New("unknown pending spends")
	check(false)
	transport.lookupErr = nil
	reader.coins = append(reader.coins, types.Vtxo{Outpoint: types.Outpoint{Txid: id}})
	check(false) // apparent payout despite an unspent original
	reader.coins = reader.coins[:1]
	check(true)
}
