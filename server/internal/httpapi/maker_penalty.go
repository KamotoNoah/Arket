package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"encoding/hex"
	"errors"
	"time"

	"github.com/btcsuite/btcd/btcutil/psbt"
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
		// An expired or swept input needs the maker's batch withdrawal.
		// Leave that path available if the monitor missed the offchain window.
		coins, err := a.observedFunding(ctx, t, d, d.Locks)
		if err != nil {
			return err
		}
		if _, err = fundingExpiry(coins, time.Now(), false); err != nil {
			return nil
		}
		p, err = a.TradeAuthority.PrepareExpiredReturn(ctx, t, d, a.now())
		if err != nil {
			return err
		}
		reserved, err := a.Store.ReserveExpiredReturn(ctx, t, d, p)
		if err != nil || !reserved {
			return err
		}
		d.ExpiryReturn = p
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
	observed := func() error {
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
	if done, _ := a.Ark.Completed(ctx, p.Operation); done {
		return observed()
	}
	if p.FinalCheckpoint == "" {
		register := func() (string, bool, error) {
			return a.registerMakerCheckpoint(ctx, t, d, p)
		}
		if d.ExpiryReturn != nil {
			if err = a.Store.RegisterExpiredReturn(ctx, id, p.Operation, register); err != nil || p.FinalCheckpoint == "" {
				return err
			}
		} else {
			signed, _, err := register()
			if err != nil {
				return err
			}
			if d.Rollover != nil {
				saved, err := a.Store.SaveRolloverCheckpoint(ctx, id, p.Operation, signed)
				if err != nil || !saved {
					return err
				}
			} else if err = a.Store.SaveMakerPenalty(ctx, id, p.Operation, signed, false); err != nil {
				return err
			}
		}
	}
	if err = a.Offchain.FinalizeTx(ctx, p.Operation, []string{p.FinalCheckpoint}); err != nil {
		return err
	}
	// If indexing is already complete, publish the result on this pass.
	// Otherwise the saved checkpoint and operation stay with the monitor.
	if done, _ := a.Ark.Completed(ctx, p.Operation); done {
		return observed()
	}
	return nil
}

func (a *API) registerMakerCheckpoint(ctx context.Context, t wire.Trade, d market.TradeDetails, p *market.MakerPenalty) (string, bool, error) {
	final, cps, err := a.pendingOffchainTx(ctx, p.Operation, p.Proof)
	if err != nil {
		return "", false, err
	}
	if final == "" {
		if d.ExpiryReturn != nil && t.State == "withdrawing" {
			coins, err := a.observedFunding(ctx, t, d, d.Locks)
			if err != nil {
				return "", false, err
			}
			// Only a confirmed sweep can end an attempted return.
			// A local clock or a lost operator reply is insufficient.
			if len(coins) == 1 && coins[0].Swept {
				return "", true, nil
			}
			if _, err = fundingExpiry(coins, time.Now(), false); err != nil {
				return "", false, err
			}
		}
		checkpoint, err := market.ParsePSBT(p.Checkpoint)
		if err != nil {
			return "", false, err
		}
		final, cps, err = a.submitOffchainTx(ctx, p.Operation, p.ArkTx, []*psbt.Packet{checkpoint})
		if err != nil {
			return "", false, err
		}
	}
	p.FinalCheckpoint, err = a.TradeAuthority.FinishMakerPenalty(ctx, *p, final, cps)
	return p.FinalCheckpoint, false, err
}
