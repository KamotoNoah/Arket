package httpapi

import (
	"context"
	"errors"

	"arket/server/internal/market"
)

// Resume only the immutable, co-signed single-bond spend retained at admission.
func (a *API) recoverPairing(ctx context.Context, operation string, saved market.Submission) error {
	if len(saved.CheckpointTxs) != 1 {
		return errors.New("expected one pairing checkpoint")
	}
	arkTx, err := market.ParsePSBT(saved.SignedArkTx)
	if err != nil || arkTx.UnsignedTx.TxID() != operation {
		return errors.New("pairing operation differs")
	}
	cp, err := market.ParsePSBT(saved.CheckpointTxs[0])
	if err != nil || len(cp.Inputs) != 1 {
		return errors.New("invalid pairing checkpoint")
	}
	reader, ok := a.Offchain.(interface {
		PendingOffchainTx(context.Context, string, string) (string, []string, error)
	})
	if !ok {
		return errors.New("pending Ark lookup unavailable")
	}
	if err := a.Offchain.Ready(ctx); err != nil {
		return err
	}
	final, checkpoints, err := reader.PendingOffchainTx(ctx, operation, saved.PendingProof)
	if err != nil {
		return err
	}
	if final == "" {
		// Submit the same bytes as the wallet, withholding checkpoint shares.
		shares := cp.Inputs[0].TaprootScriptSpendSig
		cp.Inputs[0].TaprootScriptSpendSig = nil
		unsigned, err := cp.B64Encode()
		cp.Inputs[0].TaprootScriptSpendSig = shares
		if err != nil {
			return err
		}
		var id string
		id, final, checkpoints, err = a.Offchain.SubmitTx(ctx, saved.SignedArkTx, []string{unsigned})
		if err != nil {
			return err
		}
		if id != operation {
			return errors.New("unexpected pairing operation")
		}
	}
	actual, err := market.ParsePSBT(final)
	if err != nil || market.VerifyPreparedTransaction(actual, arkTx) != nil || len(checkpoints) != 1 {
		return errors.New("invalid pairing submit response")
	}
	operator, err := market.ParsePSBT(checkpoints[0])
	if err != nil || len(operator.Inputs) != 1 || operator.UnsignedTx.TxID() != cp.UnsignedTx.TxID() {
		return errors.New("unexpected pairing checkpoint")
	}
	cp.Inputs[0].TaprootScriptSpendSig = append(cp.Inputs[0].TaprootScriptSpendSig, operator.Inputs[0].TaprootScriptSpendSig...)
	merged, err := cp.B64Encode()
	if err != nil {
		return err
	}
	if err := market.VerifyFinalCheckpoints([]string{merged}, saved.CheckpointTxs); err != nil {
		return err
	}
	return a.Offchain.FinalizeTx(ctx, operation, []string{merged})
}
