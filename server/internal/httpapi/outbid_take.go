package httpapi

import (
	"context"
	"errors"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/store"
)

// The admission job still has the taker's signed payout after a concurrent
// winner commits. Only this explicit permission can change the observation
// into an exact return. An absent contribution is never evidence of funding.
func (a *API) observeOutbidTake(ctx context.Context, job store.PendingObservation) (bool, error) {
	signed := job.Signed
	c := signed.Command
	p, err := market.DecodeTradePayload(c.Payload)
	if err != nil || !p.ReturnIfOutbid {
		return true, nil
	}
	if a.Ark == nil || a.Offchain == nil {
		return false, nil
	}
	current, err := a.Store.PublicTrade(ctx, c.TradeId)
	if err != nil {
		return false, err
	}
	candidate, plan, p, err := a.TradeAuthority.ValidateTakeReturn(current, signed)
	if err != nil || current.Taker == nil || *current.Taker == c.Actor || !validTakeRecovery(signed, plan, p) {
		return true, errors.New("invalid recovery for the outbid take")
	}
	saved, err := a.Store.SavedTakeReturn(ctx, c, p.Operation, plan.Arbiter)
	if err != nil {
		return false, err
	}
	if saved == nil {
		operator, _ := a.financialConfig()
		expiry, err := a.checkLocks(ctx, candidate, plan, p.Locks, time.Now().Add(30*time.Second), false)
		if err != nil {
			return false, nil
		}
		approved, err := a.Store.AuthorizeTakeReturn(ctx, signed, p.Operation, operator, expiry, a.TradeAuthority, nil, true)
		if err != nil {
			return false, err
		}
		saved = &approved
	}
	if !saved.Automatic || saved.Observed {
		return true, nil
	}
	payout, err := a.TradeAuthority.CheckOutbidReturn(current, candidate, plan, p, saved.Submission)
	if err != nil {
		return false, err
	}
	plan.Released, plan.Preparation = &saved.Submission, saved.Preparation
	id := payout.TxID()
	return a.Store.ResumeOutbidTake(ctx, current, c, plan, id, *saved, func(finalized bool, retain func(*market.PayoutPreparation) error) (bool, bool, error) {
		return a.executeAutomaticReturn(ctx, id, payout, plan, finalized, retain)
	})
}
