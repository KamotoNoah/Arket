package httpapi

import (
	"context"
	"errors"
	"time"

	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
)

type renewalQueue interface {
	QueuedRenewal(ctx context.Context, lookupProof, lookupMessage, proof, message string) (bool, error)
	CancelQueuedRenewal(ctx context.Context, proof, message string) error
}

type renewalRecovery struct {
	client renewalQueue
	proofs market.QueueProofs
	prior  store.RefreshAttempt
}

func (r *renewalRecovery) queued(ctx context.Context) (bool, error) {
	if time.Now().Unix() >= r.proofs.ExpiresAt {
		return false, errors.New("renewal queue authorization expired")
	}
	inspect, signed := r.proofs.Inspect, r.prior.Signed
	return r.client.QueuedRenewal(ctx, inspect.Proof, inspect.Message, signed.Proof, signed.Message)
}

// Keep a known registration when it is still queued. The queue cannot tell
// us whether a missing request was consumed by a batch. Only an expired
// signing session without released shares can advance to the SQL fence below.
func (a *API) planRenewalRecovery(ctx context.Context, t wire.Trade, d market.TradeDetails, prior store.RefreshAttempt, resume bool, replacement *market.EscrowRenewal) (*renewalRecovery, error) {
	client, ok := a.Offchain.(renewalQueue)
	if !ok {
		if resume {
			return nil, nil
		}
		return nil, errors.New("renewal queue unavailable")
	}
	approval, ok := market.CurrentEscrowRenewal(d)
	if !ok {
		return nil, errors.New("renewal approval unavailable")
	}
	proofs, err := a.TradeAuthority.SignRenewalQueue(ctx, t, d, approval.Consent.Command.Actor, prior.Signed, replacement)
	if err != nil {
		return nil, err
	}
	r := &renewalRecovery{client, proofs, prior}
	queued, err := r.queued(ctx)
	// A transport outage must not prevent listening on a known registration.
	// A mismatched or ambiguous registration remains a hard stop.
	if resume && (queued || errors.Is(err, ark.ErrQueueUnavailable)) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return r, nil
}

// Both restart and retirement must win the exact prior SQL receipt before
// touching the queue. A slow cancellation can outlive the review request, so
// wake the reviewer as soon as the claim is durable. A failed recheck leaves
// the new owner and all input reservations in place for the next recovery.
func (a *API) reclaimRenewal(ctx context.Context, t wire.Trade, d market.TradeDetails, recovery *renewalRecovery, claimed chan<- struct{}) (store.RefreshAttempt, error) {
	claim, err := a.Store.RestartDisputeRefresh(ctx, t, d, recovery.prior)
	if err != nil {
		return store.RefreshAttempt{}, err
	}
	if claimed != nil {
		close(claimed)
	}
	if err := recovery.clear(ctx); err != nil {
		return store.RefreshAttempt{}, err
	}
	if _, _, err := a.checkDisputeLocks(ctx, t, d); err != nil {
		return store.RefreshAttempt{}, err
	}
	return claim, nil
}

// Ark calls these checkpoints in order for one batch. Only a receipt returned
// by the store can authorize the next step. A known registration rejoins at
// signing without submitting another intent or claiming the inputs again.
func (a *API) refreshCheckpoints(t wire.Trade, d market.TradeDetails, signed market.DisputeRefresh, rotation *ark.SignerRotation, prior *store.RefreshAttempt, recovery *renewalRecovery) (ark.RefreshCheckpoints, <-chan struct{}) {
	claimed := make(chan struct{})
	var current store.RefreshAttempt
	register := prior == nil || recovery != nil
	if !register {
		current = *prior
		close(claimed)
	}
	verifySponsor := func(ctx context.Context) error {
		if signed.FeeSats == 0 {
			return nil
		}
		_, err := a.observeRenewalSponsor(ctx, signed)
		return err
	}
	checkpoints := ark.RefreshCheckpoints{
		IntentID: current.IntentID, Rotation: rotation, FeeSats: signed.FeeSats,
		BeforeRegistration: func(ctx context.Context) error {
			if !register {
				return errors.New("escrow registration already claimed")
			}
			register = false
			if err := verifySponsor(ctx); err != nil {
				return err
			}
			if recovery != nil {
				claim, err := a.reclaimRenewal(ctx, t, d, recovery, claimed)
				if err != nil {
					return err
				}
				// The fee coin may also have changed during cancellation.
				if err := verifySponsor(ctx); err != nil {
					return err
				}
				current = claim
				return nil
			}
			var err error
			current, err = a.Store.StartDisputeRefresh(ctx, t, d, signed)
			if err == nil {
				close(claimed)
			}
			return err
		},
		Registered: func(ctx context.Context, id string) error {
			var err error
			current, err = a.Store.SaveDisputeRefreshRegistration(ctx, t, d, current, id)
			return err
		},
		BeforeSigning: func(ctx context.Context, commitment, leaf string) error {
			var err error
			current, err = a.Store.BindDisputeRefreshBatch(ctx, t, d, current, commitment, leaf)
			return err
		},
		BeforeSignatures: func(ctx context.Context) error {
			return a.Store.ReleaseRefreshSignatures(ctx, t, d, current)
		},
	}
	return checkpoints, claimed
}

// Registration prices and provider keys can change while a lost reply is
// being reconciled. Never reuse the earlier authorization for different terms.
func (a *API) retireInterruptedRenewal(ctx context.Context, t wire.Trade, d market.TradeDetails, prior store.RefreshAttempt, reason string, replacement *market.EscrowRenewal) (bool, error) {
	if !prior.CanFence(time.Now().Unix()) {
		return false, nil
	}
	recovery, err := a.planRenewalRecovery(ctx, t, d, prior, false, replacement)
	if err != nil {
		return false, err
	}
	claim, err := a.reclaimRenewal(ctx, t, d, recovery, nil)
	if err != nil {
		return false, err
	}
	return a.Store.StopRecoveredRefresh(ctx, t, d, claim, reason)
}

// A participant has signed a fresh renewal for the same locks. A pending
// registration still owns those inputs until its original queue entry has
// been reconciled. A submitted signature share rules out replacement.
func (a *API) replaceExpiredQueue(ctx context.Context, t wire.Trade, d market.TradeDetails, prior, next market.EscrowRenewal) (bool, error) {
	attempt, err := a.Store.DisputeRefreshAttempt(ctx, t, d)
	if err != nil {
		return false, err
	}
	const reason = "The previous renewal approval expired. Review any new fee."
	if attempt == nil {
		if prior.Refresh.FeeSats > 0 {
			return a.Store.StopSponsoredRefresh(ctx, t, d, *prior.Refresh, reason)
		}
		return true, nil
	}
	if attempt.Stopped {
		return true, nil
	}
	return a.retireInterruptedRenewal(ctx, t, d, *attempt, reason, &next)
}

// Run only after RestartDisputeRefresh won the exact prior receipt. Neither
// cancellation nor an empty queue grants permission to sign a replacement.
// Always re-read the queue before retrying a deletion with an uncertain reply.
func (r *renewalRecovery) clear(ctx context.Context) error {
	for i := 0; ; i++ {
		queued, err := r.queued(ctx)
		if err != nil || !queued {
			return err
		}
		if time.Now().Unix() >= r.proofs.ExpiresAt {
			return errors.New("renewal queue authorization expired")
		}
		if i == 6 {
			return errors.New("the original renewal remains queued")
		}
		cancel := r.proofs.Cancel
		// Verify an acknowledged deletion immediately. If the request
		// persists or the reply is lost, wait and inspect again before
		// sending another proof. A conflicting request must survive.
		if err = r.client.CancelQueuedRenewal(ctx, cancel.Proof, cancel.Message); err == nil {
			if queued, err = r.queued(ctx); err != nil || !queued {
				return err
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(5 * time.Second):
		}
	}
}
