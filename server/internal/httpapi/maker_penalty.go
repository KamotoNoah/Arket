package httpapi

import (
	"arket/server/internal/market"
	"context"
	"encoding/hex"
	"errors"
	"time"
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
	p := d.ExpiryReturn
	if t.State == "draft" && d.Rollover != nil {
		p = d.Rollover
	} else if t.State == "listed" || t.State == "paused" {
		p, err = a.TradeAuthority.PrepareExpiredReturn(ctx, t, d, a.now())
		if err != nil {
			return err
		}
		reserved, err := a.Store.ReserveExpiredReturn(ctx, t, d, p)
		if err != nil || !reserved {
			return err
		}
	} else if p == nil && d.EarlyCancellation != nil && t.State == "refunding" {
		p = d.EarlyCancellation.Penalty
	}
	if p == nil {
		return nil
	}
	if p.Observed || a.now() < p.At {
		return nil
	}
	if d.Arbiter != a.TradeAuthority.PublicKey {
		return errors.New("maker penalty authority differs")
	}
	if err = a.Offchain.Ready(ctx); err != nil {
		return err
	}
	if done, _ := a.Ark.Completed(ctx, p.Operation); done {
		if d.Rollover != nil {
			pk, err := market.ContractScript(t, d, "maker_bond")
			if err != nil {
				return err
			}
			lock := market.Lock{Role: "maker_bond", Txid: p.Operation, Vout: 0, Value: market.Bond(t, "maker_bond"), Script: hex.EncodeToString(pk)}
			expiry, err := a.checkLocks(ctx, t, d, []market.Lock{lock}, time.Time{}, true)
			if err != nil {
				return err
			}
			return a.Store.FinishRollover(ctx, t, d, lock, expiry.Unix())
		}
		return a.Store.SaveMakerPenalty(ctx, id, p.Operation, "", true)
	}
	if p.FinalCheckpoint != "" {
		return a.Offchain.FinalizeTx(ctx, p.Operation, []string{p.FinalCheckpoint})
	}
	var final string
	var cps []string
	if reader, ok := a.Offchain.(interface {
		PendingOffchainTx(context.Context, string, string) (string, []string, error)
	}); ok {
		final, cps, err = reader.PendingOffchainTx(ctx, p.Operation, p.Proof)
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
	if d.Rollover != nil {
		_, err = a.Store.Pool.Exec(ctx, `UPDATE arket_v1.trades SET details=jsonb_set(details::jsonb,'{rollover,finalCheckpoint}',to_jsonb($3::text))::text WHERE id=$1 AND state='draft' AND details::jsonb#>>'{rollover,operation}'=$2`, id, p.Operation, signed)
	} else {
		err = a.Store.SaveMakerPenalty(ctx, id, p.Operation, signed, false)
	}
	if err != nil {
		return err
	}
	return a.Offchain.FinalizeTx(ctx, p.Operation, []string{signed})
}
