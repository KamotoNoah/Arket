package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"encoding/hex"
	"errors"
	"log/slog"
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
		coins, err := a.observedFunding(ctx, t, d, d.Locks)
		if err != nil {
			return err
		}
		// Only a confirmed sweep ends automatic attempts. An expired date,
		// missing input or inconclusive read must not retire this return.
		if len(coins) == 1 && coins[0].Swept {
			if err := a.TradeAuthority.CheckExpiredReturn(t, d, a.now()); err != nil {
				return err
			}
			return a.Store.PauseSweptOffer(ctx, t, d)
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
	if p.Observed || a.now() < max(p.At, p.TimelockRetryAt) {
		return nil
	}
	if d.Arbiter != a.TradeAuthority.PublicKey {
		return errors.New("maker penalty authority differs")
	}
	if err = a.Offchain.Ready(ctx); err != nil {
		// A failed network preflight says nothing about this closure.
		return a.clearMakerWait(ctx, id, p, err)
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
	if err := ctx.Err(); err != nil {
		return a.clearMakerWait(ctx, id, p, err)
	}
	// Ark checks the closure during submission. A pending lookup or finalizer
	// may also reject it. All three must keep the same reserved operation.
	recheck := func(err error) error {
		if block, locked := ark.ForfeitBlockTime(err, p.At); locked {
			now := a.now()
			retryAt := makerTimelockRetry(now, p.At, block)
			if p.TimelockRetryAt == 0 {
				slog.Info("Maker bond waiting for Ark block time", "trade", id, "unlock_at", p.At, "block_time", block, "retry_at", retryAt)
			}
			return a.Store.SetMakerTimelockRetry(ctx, id, p, retryAt)
		}
		return a.clearMakerWait(ctx, id, p, err)
	}
	if p.FinalCheckpoint == "" {
		register := func() (string, bool, error) {
			return a.registerMakerCheckpoint(ctx, t, d, p)
		}
		if d.ExpiryReturn != nil {
			if err = a.Store.RegisterExpiredReturn(ctx, id, p.Operation, register); err != nil {
				return recheck(err)
			}
			if p.FinalCheckpoint == "" {
				return nil
			}
		} else {
			signed, _, err := register()
			if err != nil {
				return recheck(err)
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
		p.TimelockRetryAt = 0
	}
	payout, err := market.ParsePSBT(p.ArkTx)
	if err != nil {
		return err
	}
	if err = a.Offchain.FinalizeTx(ctx, p.Operation, []string{p.FinalCheckpoint}); err != nil {
		return recheck(err)
	}
	// If indexing is already complete, publish the result on this pass.
	// Otherwise the saved checkpoint and operation stay with the monitor.
	if done, _ := a.Ark.CompletedPayout(ctx, p.Operation, payout.UnsignedTx); done {
		return observed()
	}
	return a.clearMakerWait(ctx, id, p, ctx.Err())
}

func (a *API) clearMakerWait(ctx context.Context, id string, p *market.MakerPenalty, cause error) error {
	if p.TimelockRetryAt == 0 || ctx.Err() == context.Canceled {
		return cause
	}
	// A timed-out probe exhausted its own budget. Give only the conditional
	// status update a short deadline. All Ark calls stay on the original one.
	if ctx.Err() == context.DeadlineExceeded {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		defer cancel()
	}
	return errors.Join(cause, a.Store.SetMakerTimelockRetry(ctx, id, p, 0))
}

// Wall time only schedules the next probe. Start with the operator's reported
// gap and increase the delay during a stall, capped at five minutes.
// Only Ark can accept the signed transaction.
func makerTimelockRetry(now, at, block int64) int64 {
	const minute = int64(time.Minute / time.Second)
	delay := max(at-block, (now-at)/2)
	return now + min(5*minute, max(2*minute, delay))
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
		final, cps, err = a.submitOffchainTx(ctx, p.Operation, p.ArkTx, []*psbt.Packet{checkpoint}, submitPolicy{allowed: true})
		if err != nil {
			return "", false, err
		}
	}
	p.FinalCheckpoint, err = a.TradeAuthority.FinishMakerPenalty(ctx, *p, final, cps)
	return p.FinalCheckpoint, false, err
}
