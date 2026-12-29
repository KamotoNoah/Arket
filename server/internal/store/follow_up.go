package store

import (
	"context"
	"log/slog"
	"time"

	"arket/server/internal/deployment"
)

func (s *Store) FlagEscrowFollowUps(ctx context.Context, now int64) error {
	// The flag, private event and notification commit together. The financial
	// revision stays stable, so a pending trader command can still replay.
	_, err := s.Pool.Exec(ctx, `
		WITH due AS (
			SELECT id FROM arket_v1.trades
			WHERE state IN ('funded','payment_sent','cancelling','disputed','adjudicating')
			  AND arket_v1.escrow_follow_up_due(details) <= $1
			ORDER BY arket_v1.escrow_follow_up_due(details),id
			LIMIT 100 FOR UPDATE SKIP LOCKED
		), flagged AS (
			UPDATE arket_v1.trades t
			-- due contains only nonempty JSON objects without this field. Keep the
			-- signed objects inside details byte-for-byte intact.
			SET details = regexp_replace(t.details,'^[[:space:]]*[{]','{"followUpFlaggedAt":'||$1::bigint||',')
			FROM due WHERE t.id=due.id
			RETURNING t.id,t.maker,t.taker,t.state,t.details::jsonb->>'arbiter' AS arbiter
		)`+recordFollowUpsSQL, now)
	return err
}

// A short page finishes a pass. The next tick can immediately revisit a
// pending batch even if no other trade needed the monitor.
const EscrowMonitorPageSize = 12

func (s *Store) DueEscrows(ctx context.Context, after string, until int64) ([]string, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id FROM arket_v1.trades
		WHERE id > $1 AND (
			(state IN ('funded','payment_sent','cancelling','disputed','adjudicating')
				AND ((details::jsonb->>'escrowExpiresAt')::bigint <= $2
					OR (details::jsonb->>'makerBondPaired'='true' AND
						COALESCE(details::jsonb #>> '{locks,0,signer}',details::jsonb->>'operator') = ANY($4::text[]))))
			OR (state='withdrawing' AND details::jsonb->>'outcome'='withdrawal'
				AND details::jsonb ? 'releaseConsent' AND NOT details::jsonb ? 'released')
			OR (state='matched' AND (details::jsonb->>'fundingDeadline')::bigint <= $5
				AND NOT (details::jsonb ?| array['outcome','paymentReadyAt'])
				AND ((NOT details::jsonb ? 'makerBondPaired' AND
					(details::jsonb #>> '{takerConsent,command,expected_revision}' = (revision-1)::text
				     OR (details::jsonb ? 'offlinePairing' AND details::jsonb #>> '{offlinePairing,operation}' IS NULL
				         AND details::jsonb #>> '{takerConsent,command,expected_revision}' = (revision-2)::text
				         AND details::jsonb #>> '{takerConsent,command,payload}' LIKE '%"conflictSignature":%')))
				    OR (maker_role='buyer' AND details::jsonb->>'makerBondPaired'='true'
				        AND details::jsonb #>> '{offlinePairing,operation}' IS NOT NULL
				        AND details::jsonb #>> '{takerConsent,command,expected_revision}' = (revision-2)::text
				        AND details::jsonb #>> '{takerConsent,command,payload}' LIKE '%"pairedSignature":%'))
				AND details::jsonb #>> '{takerConsent,command,payload}' LIKE '%"timeoutReturn":{%')
			OR (state='refunding' AND details::jsonb @? '$.earlyCancellation.returns.* ? ((@.batch == true || @.automatic == true) && !exists (@.observed) && !exists (@.swept))')
			OR (state='matched' AND details::jsonb->>'outcome'='pairing'
				AND EXISTS (SELECT 1 FROM arket_v1.events e WHERE e.trade_id=trades.id AND e.revision=trades.revision
					AND e.kind='trade_changed' AND ((e.action='pair_bond' AND e.actor=trades.maker)
						OR (e.action='match' AND e.actor=trades.taker AND trades.details::jsonb #>> '{offlinePairing,operation}' IS NOT NULL))
					AND e.occurred_at <= now()-interval '30 seconds'))
		)
		ORDER BY id LIMIT $3`, after, until, EscrowMonitorPageSize, deployment.RetiredSignerKeys(), time.Now().Unix())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (s *Store) MonitorEscrow(ctx context.Context, renew func(context.Context)) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		run, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := s.FlagEscrowFollowUps(run, time.Now().Unix())
		cancel()
		if err != nil && ctx.Err() == nil {
			slog.Warn("Could not flag escrow follow-ups", "error", err)
		}
		if ctx.Err() == nil {
			renew(ctx)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
