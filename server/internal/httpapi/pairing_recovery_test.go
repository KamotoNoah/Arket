package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"arket/server/internal/market"
	"github.com/btcsuite/btcd/btcutil/psbt"
)

type pendingExecutionTransport struct {
	executionTransport
	operation, proof, final string
	err                     error
}

func (p *pendingExecutionTransport) PendingOffchainTx(_ context.Context, operation, proof string) (string, []string, error) {
	p.operation, p.proof = operation, proof
	if p.final != "" {
		return p.final, []string{"saved operator signature"}, nil
	}
	return "", nil, p.err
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
	share := &psbt.TaprootScriptSpendSig{Signature: []byte{1}}
	cp.Inputs[0].TaprootScriptSpendSig = []*psbt.TaprootScriptSpendSig{share}
	api := &API{Offchain: &executionTransport{}}
	resume := func() (string, []string, error) {
		return api.recoverOrSubmit(t.Context(), id, saved.SignedArkTx, "bound proof", []*psbt.Packet{cp})
	}
	if _, _, err = resume(); err == nil {
		t.Fatal("submitted without a pending lookup")
	}
	transport := &pendingExecutionTransport{err: errors.New("lookup interrupted")}
	api.Offchain = transport
	if _, _, err = resume(); !errors.Is(err, transport.err) || transport.submits != 0 || transport.proof != "bound proof" || transport.operation != id {
		t.Fatal("a failed lookup must preserve the exact operation", err)
	}
	transport.err, transport.final = nil, "pending transaction"
	if tx, cps, err := resume(); err != nil || tx != transport.final || len(cps) != 1 || cps[0] != "saved operator signature" || transport.submits != 0 {
		t.Fatal("lost reply did not resume the saved registration", err)
	}
	transport.final = ""
	if tx, cps, err := resume(); err != nil || tx != saved.SignedArkTx || len(cps) != 1 || cps[0] != saved.CheckpointTxs[0] || transport.submits != 1 {
		t.Fatal("registration must withhold the retained signature", err)
	}
	if sigs := cp.Inputs[0].TaprootScriptSpendSig; len(sigs) != 1 || sigs[0] != share {
		t.Fatal("registration mutated the retained checkpoint")
	}
}
