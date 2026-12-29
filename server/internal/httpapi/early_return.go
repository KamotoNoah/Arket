package httpapi

import (
	"context"
	"errors"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func openCancellation(t *wire.Trade, d *market.TradeDetails, signed wire.SignedTradeCommand, timeout bool) {
	d.Outcome = "early_refund"
	d.EarlyCancellation = &market.EarlyCancellation{Consent: signed, Returns: map[string]market.EarlyReturn{}, MakerTimeout: timeout}
	t.State = "refunding"
}

func (a *API) prepareReturn(t wire.Trade, d *market.TradeDetails, signed wire.SignedTradeCommand, payout market.Submission, automatic bool) (market.TradeDetails, error) {
	actor := signed.Command.Actor
	d.EarlyCancellation.Returns[actor] = market.EarlyReturn{Consent: signed, Payout: payout, Automatic: automatic}
	plan, err := market.EarlyReturnPlan(t, *d, actor)
	if err != nil {
		return plan, err
	}
	if err := market.EarlyReturnApproved(t, plan, payout); err != nil {
		return plan, err
	}
	var required []string
	if d.EarlyCancellation.MakerTimeout {
		required = []string{market.Person(t, *d, market.Role(t, actor)).Key}
	}
	return plan, market.ValidatePayout(t, plan, payout, a.TradeAuthority.CheckpointScript, required...)
}

// Both transports retain the same independently authorized maker claim.
func (a *API) savePenalty(ctx context.Context, t wire.Trade) func(*market.TradeDetails) error {
	return func(next *market.TradeDetails) error {
		penalty, err := a.TradeAuthority.PrepareMakerPenalty(ctx, t, *next)
		next.EarlyCancellation.Penalty = penalty
		return err
	}
}

func (a *API) commitEarlyReturn(ctx context.Context, t wire.Trade, plan market.TradeDetails, actor string, payout market.Submission) func(*market.TradeDetails) error {
	return func(next *market.TradeDetails) error {
		value, err := a.TradeAuthority.ReturnEarly(ctx, t, plan, payout)
		if err != nil {
			return err
		}
		leg := next.EarlyCancellation.Returns[actor]
		leg.Payout = value
		next.EarlyCancellation.Returns[actor] = leg
		if next.EarlyCancellation.MakerTimeout {
			return a.savePenalty(ctx, t)(next)
		}
		// The maker's cancellation won the locked revision. Reuse the
		// exact full return signed by this taker, never a maker payout.
		if actor == t.Maker && next.EarlyCancellation.Consent.Command.Actor == actor &&
			next.TakerConsent != nil && t.Taker != nil && a.Offchain != nil {
			consent := next.TakerConsent
			p, err := market.DecodeTradePayload(consent.Command.Payload)
			if err != nil || !p.ReturnIfCancelled || p.Payout == nil {
				return nil
			}
			leg := market.EarlyReturn{Automatic: true, Consent: *consent, Payout: *p.Payout}
			next.EarlyCancellation.Returns[*t.Taker] = leg
			peer, err := market.EarlyReturnPlan(t, *next, *t.Taker)
			if err != nil {
				return err
			}
			leg.Payout, err = a.TradeAuthority.ReturnEarly(ctx, t, peer, leg.Payout)
			if err != nil {
				return err
			}
			next.EarlyCancellation.Returns[*t.Taker] = leg
		}
		return nil
	}
}

// The original, retained take is the recovery record for this authorization.
// No new wallet session, standing grant or unsigned closure is accepted here.
func (a *API) startAutomaticReturn(ctx context.Context, t wire.Trade, d market.TradeDetails) error {
	operator, _ := a.financialConfig()
	// A newly delegated claim needs a live execution path. A retired
	// contract or swept output can still use the wallet's reviewed return.
	if a.TradeAuthority == nil || a.Ark == nil || a.Offchain == nil || d.Arbiter != a.TradeAuthority.PublicKey ||
		d.Operator != operator || d.EscrowSigner() != operator || d.Bitcoin != nil || d.Dispute != nil || d.PairingConsent != nil {
		return nil
	}
	signed, ok := market.AutomaticTimeout(t, d, time.Now().Unix())
	if !ok {
		return nil
	}
	c := signed.Command
	p, err := market.DecodeTradePayload(c.Payload)
	if err != nil || p.Payout == nil {
		return errors.New("invalid signed timeout return")
	}
	openCancellation(&t, &d, signed, true)
	plan, err := a.prepareReturn(t, &d, signed, *p.Payout, true)
	if err != nil {
		return err
	}
	// Preserve the signed safety margin. If a monitor was offline for most
	// of the lifetime, leave the user free to choose a batch instead.
	expiry, err := a.checkLocks(ctx, t, d, plan.Locks, time.Now().Add(time.Duration(d.Reserve)*time.Second), false)
	if err != nil {
		return err
	}
	market.PutDetails(&t, d)
	result, err := a.Store.ApplyTrade(ctx, c, t, nil, expiry, nil, a.commitEarlyReturn(ctx, t, plan, c.Actor, *p.Payout))
	if err != nil || result.Status == 409 {
		return err
	}
	if result.Status != 200 {
		return errors.New("could not commit the signed timeout return")
	}
	// Only the persisted, cosigned leg may be dispatched, including after restart.
	current, err := a.Store.PublicTrade(ctx, t.Id)
	if err != nil {
		return err
	}
	details, err := market.ReadDetails(current)
	if err != nil {
		return err
	}
	return a.advanceAutomaticReturn(ctx, current, details)
}
