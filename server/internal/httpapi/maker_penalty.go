package httpapi

import (
	"arket/server/internal/market"
	"context"
	"errors"
)

// Retry only the immutable transaction stored when the claim was accepted.
// Observing it or recovering its pending operator reply handles lost replies
// and restarts without selecting another input or creating a second payout.
func (a *API) advanceMakerPenalty(ctx context.Context, id string) error {
	t, err := a.Store.PublicTrade(ctx, id)
	if err != nil {
		return err
	}
	d, err := market.ReadDetails(t)
	if err != nil {
		return err
	}
	if d.EarlyCancellation == nil || d.EarlyCancellation.Penalty == nil {
		return nil
	}
	p := d.EarlyCancellation.Penalty
	if p.Observed || a.now() < p.At || t.State != "refunding" {
		return nil
	}
	if d.Arbiter != a.TradeAuthority.PublicKey {
		return errors.New("maker penalty authority differs")
	}
	if err = a.Offchain.Ready(ctx); err != nil {
		return err
	}
	if done, _ := a.Ark.Completed(ctx, p.Operation); done {
		return a.Store.SaveMakerPenalty(ctx, id, p.Operation, "", true)
	}
	if p.FinalCheckpoint != "" {
		return a.Offchain.FinalizeTx(ctx, p.Operation, []string{p.FinalCheckpoint})
	}
	var final string
	var cps []string
	if reader, ok := a.Offchain.(interface {
		PendingMakerPenalty(context.Context, string, string) (string, []string, error)
	}); ok {
		final, cps, err = reader.PendingMakerPenalty(ctx, p.Operation, p.Proof)
	}
	if final == "" {
		var submitted string
		submitted, final, cps, err = a.Offchain.SubmitTx(ctx, p.ArkTx, []string{p.Checkpoint})
		if err != nil {
			return err
		}
		if submitted != p.Operation {
			return errors.New("unexpected penalty transaction id")
		}
	}
	signed, err := a.TradeAuthority.FinishMakerPenalty(ctx, *p, final, cps)
	if err != nil {
		return err
	}
	if err = a.Store.SaveMakerPenalty(ctx, id, p.Operation, signed, false); err != nil {
		return err
	}
	return a.Offchain.FinalizeTx(ctx, p.Operation, []string{signed})
}
