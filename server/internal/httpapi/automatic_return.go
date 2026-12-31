package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"arket/server/internal/ark"
	"arket/server/internal/deployment"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcutil/psbt"
	btcwire "github.com/btcsuite/btcd/wire"
)

func pendingAutomaticReturn(t wire.Trade, d market.TradeDetails) bool {
	if t.State != "refunding" || t.Taker == nil || d.EarlyCancellation == nil {
		return false
	}
	leg := d.EarlyCancellation.Returns[*t.Taker]
	return leg.Automatic && !leg.Swept && leg.Observed == ""
}

// A persisted return can be resumed without wallet or authority keys.
// Verify both consents, the trigger and the fully cosigned spend again
// before giving any transaction or pending proof to the provider.
func (a *API) advanceAutomaticReturn(ctx context.Context, t wire.Trade, d market.TradeDetails) error {
	if !pendingAutomaticReturn(t, d) {
		return nil
	}
	c := d.EarlyCancellation
	leg := c.Returns[*t.Taker]
	if a.TradeAuthority == nil || a.Ark == nil || a.Offchain == nil {
		return errors.New("automatic return transport unavailable")
	}
	approval, err := market.DecodeTradePayload(c.Consent.Command.Payload)
	if err != nil || !slices.Equal(approval.Locks, d.Locks) {
		return errors.New("automatic return consent differs from the original contributions")
	}
	operator, _ := a.financialConfig()
	matched, original := t, d
	matched.State, original.Outcome, original.EarlyCancellation = "matched", "", nil
	if leg.Batch || d.Bitcoin != nil || d.Dispute != nil ||
		d.Arbiter != a.TradeAuthority.PublicKey || d.EscrowSigner() != d.Operator ||
		d.Operator != operator && !deployment.SignerSuccessor(d.Operator, operator) ||
		d.Maker.Actor != t.Maker || d.Taker == nil || d.Taker.Actor != *t.Taker ||
		!market.CanCancelEarly(matched, original, c.Consent.Command.Actor) {
		return errors.New("automatic return differs from the cancelled match")
	}
	if c.MakerTimeout {
		if c.Penalty == nil || c.Consent.Signature != leg.Consent.Signature ||
			!market.CanCloseMakerTimeout(matched, original, *t.Taker, time.Now().Unix()) {
			return errors.New("automatic return differs from the expired match")
		}
	} else if c.Penalty != nil || c.Consent.Command.Actor != t.Maker || leg.Consent.Command.Action != "match" ||
		market.VerifyMatch(t.Id, d, d.Arbiter) != nil {
		return errors.New("missing maker cancellation for this take")
	}
	plan, err := market.EarlyReturnPlan(t, d, *t.Taker)
	if err != nil {
		return err
	}
	if err := market.EarlyReturnApproved(t, plan, leg.Payout); err != nil {
		return err
	}
	if err := market.ValidatePayout(t, plan, leg.Payout, a.TradeAuthority.CheckpointScript, d.Taker.Key, d.Arbiter); err != nil {
		return err
	}
	tx, err := market.ParsePSBT(leg.Payout.SignedArkTx)
	if err != nil {
		return err
	}
	operation := tx.UnsignedTx.TxID()
	return a.Store.ResumeAutomaticReturn(ctx, t, d, operation, func(finalized bool, retain func(*market.PayoutPreparation) error) (bool, bool, error) {
		return a.executeAutomaticReturn(ctx, operation, tx.UnsignedTx, plan, finalized, retain)
	})
}

func (a *API) executeAutomaticReturn(ctx context.Context, operation string, payout *btcwire.MsgTx, plan market.TradeDetails, finalized bool, retain func(*market.PayoutPreparation) error) (seen, acknowledged bool, err error) {
	prep := plan.Preparation
	if prep != nil {
		if err := market.ValidatePreparation(plan, prep); err != nil {
			return false, false, err
		}
		// A lost finalization reply may already have removed the pending
		// entry. Only an independently observed payout completes this leg.
		if seen, err := a.Ark.CompletedPayout(ctx, operation, payout); seen || finalized {
			return seen, false, err
		}
	} else if finalized {
		return false, false, errors.New("missing finalized return preparation")
	}
	pending, err := a.prepareAutomaticReturn(ctx, operation, plan)
	if err != nil {
		return false, false, err
	}
	if prep == nil {
		if err := retain(pending); err != nil {
			return false, false, err
		}
		prep = pending
	}
	finalErr := a.Offchain.FinalizeTx(ctx, operation, prep.Checkpoints)
	seen, err = a.Ark.CompletedPayout(ctx, operation, payout)
	if seen {
		return true, finalErr == nil, nil
	}
	return false, finalErr == nil, errors.Join(finalErr, err)
}

func (a *API) hasPending(ctx context.Context, proof string) (bool, error) {
	reader, ok := a.Offchain.(interface {
		HasPending(context.Context, string) (bool, error)
	})
	if !ok {
		return false, errors.New("pending contribution lookup unavailable")
	}
	return reader.HasPending(ctx, proof)
}

// Ark may drop a pending entry on restart. Before replaying the exact
// transaction, recoverOrSubmit requires a successful empty lookup and a
// fresh observation of the original unspent contribution. A saved final
// acknowledgement always takes the observation-only path above.
func (a *API) prepareAutomaticReturn(ctx context.Context, operation string, plan market.TradeDetails) (*market.PayoutPreparation, error) {
	if err := a.Offchain.Ready(ctx); err != nil {
		return nil, err
	}
	saved := plan.Released
	if len(saved.CheckpointTxs) == 0 || len(saved.CheckpointTxs) > market.EscrowLockCount {
		return nil, errors.New("invalid return checkpoint count")
	}
	packets := make([]*psbt.Packet, len(saved.CheckpointTxs))
	retained := make(map[string]*psbt.Packet, len(packets))
	for i, encoded := range saved.CheckpointTxs {
		cp, err := market.ParsePSBT(encoded)
		if err != nil || len(cp.Inputs) != 1 {
			return nil, errors.New("invalid return checkpoint")
		}
		packets[i] = cp
		retained[cp.UnsignedTx.TxID()] = cp
	}
	result, err := a.recoverOrSubmit(ctx, operation, saved.SignedArkTx, saved.PendingProof, packets, submitPolicy{allowed: true})
	if err == errSweptRecoveryInput {
		// The exact operation was absent. Also rule out a different pending
		// spend of the same input and any indexed taker payout, even when
		// the provider no longer serves the virtual transaction itself.
		pending, err := a.hasPending(ctx, saved.PendingProof)
		if err != nil {
			return nil, err
		}
		if pending {
			return nil, errors.New("swept contribution still has a pending spend")
		}
		found, err := a.Ark.FundingSnapshot(ctx, []ark.FundingOutput{{Outpoint: types.Outpoint{Txid: operation, VOut: 0}}})
		if err != nil {
			return nil, err
		}
		if len(found) != 0 {
			return nil, errors.New("swept contribution has an indexed return")
		}
		return nil, store.ErrAutomaticReturnSwept
	}
	if err != nil {
		return nil, err
	}
	merged, _, err := mergeOperatorCheckpoints(retained, result.checkpoints, false)
	if err != nil {
		return nil, err
	}
	response, err := json.Marshal(map[string]any{"arkTxid": operation, "finalArkTx": result.tx, "signedCheckpointTxs": result.checkpoints})
	if err != nil {
		return nil, err
	}
	pending := &market.PayoutPreparation{Response: response, Checkpoints: merged}
	return pending, market.ValidatePreparation(plan, pending)
}
