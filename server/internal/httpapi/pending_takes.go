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

// Claim a short retry window before observing Ark. A crash only delays the
// next observation. The offer transaction remains the sole Match decision.
func (a *API) checkPendingTake(ctx context.Context) (bool, error) {
	var cmdRaw, archiveRaw []byte
	var obsolete bool
	err := a.Store.Pool.QueryRow(ctx, `WITH candidate AS (
 SELECT actor,command_id FROM arket_v1.pending_takes WHERE due<=now()
 ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED
 ), job AS (
 UPDATE arket_v1.pending_takes p SET due=now()+interval '4 seconds' FROM candidate c
 WHERE (p.actor,p.command_id)=(c.actor,c.command_id) RETURNING p.*
 )
 SELECT j.signed,r.result,(j.expires_at<=now() OR t.state<>'listed' OR t.revision<>j.revision)
 FROM job j JOIN arket_v1.commands r ON r.actor=j.account AND r.command_id=j.recovery_id
 JOIN arket_v1.trades t ON t.id=j.trade_id`).Scan(&cmdRaw, &archiveRaw, &obsolete)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var signed wire.SignedTradeCommand
	if err = json.Unmarshal(cmdRaw, &signed); err != nil {
		return true, err
	}
	c := signed.Command
	if !obsolete {
		var archived wire.StoredCoordinatorRecovery
		if err = json.Unmarshal(archiveRaw, &archived); err != nil {
			return true, err
		}
		signed.Recovery = &archived.Recovery
		if c.Action != "match" || !market.ValidateTradeCommand(c) || !market.Verify(c.Actor, signed.Signature, market.TradeCommandBytes(c)) || signed.Recovery.RequestDigest != market.TradeDigest(c) {
			return true, errors.New("invalid stored Take consent")
		}
		result, failure := a.applyAuthenticatedTrade(ctx, signed, false, nil)
		if (failure != nil && failure.Code != "take_expired") || (failure == nil && result.Status != 200) {
			return true, nil
		}
	}
	_, err = a.Store.Pool.Exec(ctx, `DELETE FROM arket_v1.pending_takes WHERE actor=$1 AND command_id=$2`, c.Actor, c.CommandId)
	return true, err
}

func (a *API) runPendingTakes(ctx context.Context, wake <-chan struct{}) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for ctx.Err() == nil {
		attempt, cancel := context.WithTimeout(ctx, 10*time.Second)
		worked, err := a.checkPendingTake(attempt)
		cancel()
		if err != nil && ctx.Err() == nil {
			slog.Warn("pending Take observation", "error", err)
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
