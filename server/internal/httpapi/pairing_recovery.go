package httpapi

import (
	"context"
	"encoding/hex"
	"errors"

	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/chaincfg/chainhash"
)

func (a *API) pendingOffchainTx(ctx context.Context, operation, proof string) (string, []string, error) {
	reader, ok := a.Offchain.(interface {
		PendingOffchainTx(context.Context, string, string) (string, []string, error)
	})
	if !ok {
		return "", nil, errors.New("pending Ark lookup unavailable")
	}
	return reader.PendingOffchainTx(ctx, operation, proof)
}

// A pending lookup failure leaves the original operation untouched. Only a
// successful empty lookup permits submitting the saved transaction.
func (a *API) recoverOrSubmit(ctx context.Context, operation, tx, proof string, checkpoints []*psbt.Packet) (string, []string, error) {
	final, signed, err := a.pendingOffchainTx(ctx, operation, proof)
	if err != nil || final != "" {
		return final, signed, err
	}
	return a.submitOffchainTx(ctx, operation, tx, checkpoints)
}

func (a *API) submitOffchainTx(ctx context.Context, operation, tx string, checkpoints []*psbt.Packet) (string, []string, error) {
	unsigned := make([]string, len(checkpoints))
	for i, cp := range checkpoints {
		encoded, err := market.UnsignedCheckpoint(cp)
		if err != nil {
			return "", nil, err
		}
		unsigned[i] = encoded
	}
	id, final, signed, err := a.Offchain.SubmitTx(ctx, tx, unsigned)
	if err == nil && id != operation {
		return "", nil, errors.New("unexpected Ark transaction id")
	}
	return final, signed, err
}

// Pairing is already fully authorized when the maker's pair_bond receipt
// commits. No wallet keys, approval policy or fresh signature are available
// to the monitor. A match by itself never reaches this path.
func (a *API) advanceSavedPairing(ctx context.Context, t wire.Trade, d market.TradeDetails) error {
	lock, err := market.PairingLock(t, d)
	if err != nil {
		return err
	}
	operator, _ := a.financialConfig()
	if d.Operator != operator {
		return errors.New("saved pairing belongs to another Ark operator")
	}
	if err = a.TradeAuthority.VerifySavedPairing(t, d, lock); err != nil {
		return err
	}
	_, _, err = a.resumePairing(ctx, t, d, lock, true)
	return err
}

// A wrong output is never evidence of absence. A previously indexed output
// can since have been swept, so observation here is distinct from the buyer's
// later check of spendability before opening the payment window.
func (a *API) observePairing(ctx context.Context, lock market.Lock) (bool, error) {
	point := types.Outpoint{Txid: lock.Txid, VOut: lock.Vout}
	snapshot, err := a.Ark.FundingSnapshot(ctx, []ark.FundingOutput{{Outpoint: point, Script: lock.Script, Amount: uint64(lock.Value)}})
	if err != nil {
		return false, err
	}
	coin, found := snapshot[point]
	if found && (coin.Script != lock.Script || coin.Amount != uint64(lock.Value) || len(coin.Assets) != 0) {
		return false, errors.New("observed paired deposit differs")
	}
	return found, nil
}

func (a *API) resumePairing(ctx context.Context, t wire.Trade, d market.TradeDetails, lock market.Lock, monitor bool) (observed, conflict bool, err error) {
	observed, err = a.Store.ResumePairing(ctx, t, d, lock, monitor, func() (bool, error) {
		if seen, err := a.observePairing(ctx, lock); err != nil || seen {
			return seen, err
		}
		// Before cutoff the wallet alone can initiate submission. The monitor
		// can finish a pending operator reply even if both phones are closed.
		allowSubmit := !monitor || a.now() >= d.FundingDeadline
		recoveryErr := a.recoverPairing(ctx, lock.Txid, *d.Released, allowSubmit)
		// Finalization may have succeeded despite a lost reply.
		seen, err := a.observePairing(ctx, lock)
		if seen || err != nil {
			return seen, err
		}
		if recoveryErr != nil && !monitor && t.MakerRole == "seller" {
			conflict = a.sellerPairingConflicted(ctx, lock.Txid, *d.Released)
		}
		return false, recoveryErr
	})
	return
}

// Resume the exact co-signed pairing admitted under the trade lock. The
// provider may return checkpoints in any order, including on a lost reply.
func (a *API) recoverPairing(ctx context.Context, operation string, saved market.Submission, allowSubmit bool) error {
	arkTx, err := market.ParsePSBT(saved.SignedArkTx)
	if err != nil || arkTx.UnsignedTx.TxID() != operation || len(saved.CheckpointTxs) == 0 || len(saved.CheckpointTxs) != len(arkTx.Inputs) {
		return errors.New("pairing operation differs")
	}
	retained := make(map[string]*psbt.Packet, len(saved.CheckpointTxs))
	packets := make([]*psbt.Packet, len(saved.CheckpointTxs))
	for i, encoded := range saved.CheckpointTxs {
		cp, err := market.ParsePSBT(encoded)
		if err != nil || len(cp.Inputs) != 1 || retained[cp.UnsignedTx.TxID()] != nil ||
			arkTx.UnsignedTx.TxIn[i].PreviousOutPoint.Hash != cp.UnsignedTx.TxHash() {
			return errors.New("invalid pairing checkpoint")
		}
		retained[cp.UnsignedTx.TxID()] = cp
		packets[i] = cp
	}
	if err := a.Offchain.Ready(ctx); err != nil {
		return err
	}
	var final string
	var checkpoints []string
	if allowSubmit {
		final, checkpoints, err = a.recoverOrSubmit(ctx, operation, saved.SignedArkTx, saved.PendingProof, packets)
	} else {
		final, checkpoints, err = a.pendingOffchainTx(ctx, operation, saved.PendingProof)
		if err == nil && final == "" {
			return nil
		}
	}
	if err != nil {
		return err
	}
	actual, err := market.ParsePSBT(final)
	if err != nil || market.VerifyPreparedTransaction(actual, arkTx) != nil || len(checkpoints) != len(retained) {
		return errors.New("invalid pairing submit response")
	}
	merged := make([]string, len(checkpoints))
	for i, encoded := range checkpoints {
		operator, err := market.ParsePSBT(encoded)
		if err != nil || len(operator.Inputs) != 1 {
			return errors.New("invalid operator checkpoint")
		}
		id := operator.UnsignedTx.TxID()
		cp := retained[id]
		if cp == nil {
			return errors.New("unexpected pairing checkpoint")
		}
		delete(retained, id)
		cp.Inputs[0].TaprootScriptSpendSig = append(cp.Inputs[0].TaprootScriptSpendSig, operator.Inputs[0].TaprootScriptSpendSig...)
		merged[i], err = cp.B64Encode()
		if err != nil {
			return err
		}
	}
	if err := market.VerifyFinalCheckpoints(merged, saved.CheckpointTxs); err != nil {
		return err
	}
	return a.Offchain.FinalizeTx(ctx, operation, merged)
}

// A seller can spend a wallet input outside Arket after signing. Only retire
// that pairing when a conflicting spend is recorded and the original bond
// remains intact. Missing inputs, expiry and lost replies prove neither.
func (a *API) sellerPairingConflicted(ctx context.Context, operation string, saved market.Submission) bool {
	if len(saved.CheckpointTxs) < 2 {
		return false
	}
	inputs := make([]ark.FundingOutput, len(saved.CheckpointTxs))
	for i, encoded := range saved.CheckpointTxs {
		cp, err := market.ParsePSBT(encoded)
		if err != nil || len(cp.Inputs) != 1 || cp.Inputs[0].WitnessUtxo == nil {
			return false
		}
		point, out := cp.UnsignedTx.TxIn[0].PreviousOutPoint, cp.Inputs[0].WitnessUtxo
		inputs[i] = ark.FundingOutput{Outpoint: types.Outpoint{Txid: point.Hash.String(), VOut: point.Index}, Script: hex.EncodeToString(out.PkScript), Amount: uint64(out.Value)}
	}
	coins, err := a.Ark.FundingSnapshot(ctx, inputs)
	if err != nil || len(coins) != len(inputs) {
		return false
	}
	bond, err := ark.ExactFundingGroup(coins, inputs[:1])
	if err != nil || bond[0].Swept || bond[0].SpentBy != "" || bond[0].ArkTxid != "" || bond[0].SettledBy != "" {
		return false
	}
	for _, input := range inputs[1:] {
		v := coins[input.Outpoint]
		if v.Amount != input.Amount || v.Script != input.Script || len(v.Assets) != 0 || v.ArkTxid == operation || v.SettledBy == operation {
			return false
		}
	}
	for _, input := range inputs[1:] {
		v := coins[input.Outpoint]
		if !v.Spent {
			continue
		}
		// SpentBy names a forfeit or checkpoint, never the Ark payment.
		if v.SettledBy != "" {
			if v.ArkTxid != "" || !market.ValidKey(v.SettledBy) || v.SettledBy == (chainhash.Hash{}).String() {
				return false
			}
		} else {
			if !market.ValidKey(v.ArkTxid) {
				continue
			}
			if complete, err := a.Ark.CompletedSpend(ctx, v); err != nil || !complete {
				return false
			}
		}
		final, pending, err := a.pendingOffchainTx(ctx, operation, saved.PendingProof)
		return err == nil && final == "" && len(pending) == 0
	}
	return false
}
