package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

// Claim only due work. A crash delays the next observation without reopening
// dispatch. Only Match needs its encrypted archive, even for large payouts.
func (a *API) checkPendingObservation(ctx context.Context) (bool, error) {
	var actor, id, trade, revision, operation, recoveryID string
	var raw, archive []byte
	var obsolete bool
	err := a.Store.Pool.QueryRow(ctx, `WITH candidate AS (
 SELECT actor,command_id FROM arket_v1.pending_observations WHERE due<=now()
 ORDER BY due,actor,command_id LIMIT 1 FOR UPDATE SKIP LOCKED
 ), job AS (
 UPDATE arket_v1.pending_observations p SET due=now()+interval '4 seconds' FROM candidate c
 WHERE (p.actor,p.command_id)=(c.actor,c.command_id) RETURNING p.*,coalesce(p.signed->'command'->>'action','') AS action
 )
 SELECT j.actor,j.command_id,j.trade_id,j.revision::text,j.operation,j.recovery_id,j.signed,
 CASE WHEN j.action='match' AND t.state='listed' AND t.revision=j.revision AND j.expires_at>now() THEN r.result END,
 (j.expires_at<=now() OR t.revision IS DISTINCT FROM j.revision OR r.command_id IS NULL OR (j.action='match' AND t.state<>'listed'))
 FROM job j LEFT JOIN arket_v1.commands r ON r.actor=j.account AND r.command_id=j.recovery_id AND r.status=202
 LEFT JOIN arket_v1.trades t ON t.id=j.trade_id`).Scan(&actor, &id, &trade, &revision, &operation, &recoveryID, &raw, &archive, &obsolete)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	discard := func(reason error) (bool, error) {
		_, err := a.Store.Pool.Exec(ctx, `DELETE FROM arket_v1.pending_observations WHERE actor=$1 AND command_id=$2 AND operation=$3`, actor, id, operation)
		return true, errors.Join(reason, err)
	}
	if obsolete {
		return discard(nil)
	}
	var signed wire.SignedTradeCommand
	if err = json.Unmarshal(raw, &signed); err != nil {
		return discard(err)
	}
	c := signed.Command
	if c.Actor != actor || c.CommandId != id || c.TradeId != trade || c.ExpectedRevision != revision ||
		signed.Recovery != nil || signed.TakeObservation != nil || !market.ValidateTradeCommand(c) ||
		!market.Verify(c.Actor, signed.Signature, market.TradeCommandBytes(c)) {
		return discard(errors.New("invalid stored observation consent"))
	}
	var scope struct{ Generation, Operation string }
	if json.Unmarshal([]byte(c.Payload), &scope) != nil || !market.ValidID(scope.Generation) ||
		!market.ValidKey(operation) || scope.Operation != operation {
		return discard(errors.New("invalid stored observation scope"))
	}
	var admission tradeAdmission
	switch c.Action {
	case "match":
		var archived wire.StoredCoordinatorRecovery
		if json.Unmarshal(archive, &archived) != nil || market.RecoveryID(archived.Recovery) != recoveryID ||
			archived.Recovery.Generation != scope.Generation || archived.Recovery.RequestDigest != market.TradeDigest(c) {
			return discard(errors.New("invalid stored Take recovery"))
		}
		signed.Recovery = &archived.Recovery
	case "complete":
		if c.Payload != completionPayload(scope.Generation, operation) ||
			recoveryID != market.RecoveryID(wire.CoordinatorRecovery{Authority: a.TradeAuthority.PublicKey,
				TradeId: trade, Generation: scope.Generation, OperationId: operation, Phase: "finalize"}) {
			return discard(errors.New("invalid stored completion scope"))
		}
		admission.observeOperation = operation
	default:
		return discard(errors.New("unsupported stored observation"))
	}
	// The normal trade transaction commits the receipt and removes the job.
	// Missing or partial output evidence leaves the signed request pending.
	_, failure := a.applyAuthenticatedTrade(ctx, signed, admission)
	if failure != nil && (failure.Code == "take_expired" || failure.Code == "revision_changed") {
		return discard(nil)
	}
	return true, nil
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
