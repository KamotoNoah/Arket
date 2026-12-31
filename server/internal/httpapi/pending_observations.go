package httpapi

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"arket/server/internal/store"
)

func (a *API) checkPendingObservation(ctx context.Context) (bool, error) {
	return a.Store.ObservePending(ctx, a.TradeAuthority.PublicKey, func(job store.PendingObservation) (bool, error) {
		c := job.Signed.Command
		if _, ok := a.tradeAuthorization(authSession{Actors: []string{c.Actor}}, job.Signed); !ok {
			return true, errors.New("invalid stored observation consent")
		}
		if job.OtherWinner {
			return a.observeOutbidTake(ctx, job)
		}
		var admission tradeAdmission
		if c.Action == "complete" {
			if c.Payload != completionPayload(job.Generation, job.Operation) {
				return true, errors.New("invalid stored completion scope")
			}
			admission.observeOperation = job.Operation
		}
		// Only observe. Missing or partial outputs leave the command pending.
		result, failure := a.applyAuthenticatedTrade(ctx, job.Signed, admission)
		if job.SealedTake && (failure != nil || result.Status != 200) {
			return false, a.observeJoint(ctx, job)
		}
		return failure != nil && (failure.Code == "take_expired" || failure.Code == "revision_changed"), nil
	})
}

func (a *API) runPendingObservations(ctx context.Context, wake <-chan struct{}) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for ctx.Err() == nil {
		attempt, cancel := context.WithTimeout(ctx, 10*time.Second)
		worked, err := a.checkPendingObservation(attempt)
		cancel()
		if err != nil && ctx.Err() == nil {
			slog.Warn("pending trade observation", "error", err)
		}
		if worked && err == nil {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-wake:
		}
	}
}
