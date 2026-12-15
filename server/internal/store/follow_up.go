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
		), fence AS MATERIALIZED (
			SELECT pg_advisory_xact_lock(186202) FROM (SELECT count(*) FROM due HAVING count(*) > 0) AS locked
		), flagged AS (
			UPDATE arket_v1.trades t
			-- due contains only nonempty JSON objects without this field. Keep the
			-- signed objects inside details byte-for-byte intact.
			SET details = regexp_replace(t.details,'^[[:space:]]*[{]','{"followUpFlaggedAt":'||$1::bigint||',')
			FROM due CROSS JOIN fence WHERE t.id=due.id RETURNING t.id,t.maker,t.taker,t.state,t.details
		), events AS (
		INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at,actor,action,state)
		SELECT 'chat_changed',id,nextval('arket_v1.events_seq_seq'),ARRAY[maker,taker],clock_timestamp(),
		       details::jsonb->>'arbiter','escrow_follow_up',state FROM flagged RETURNING audience
		)
		SELECT pg_notify('arket_v1_events',array_to_string(audience,' ')) FROM events`, now)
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
			OR (state='refunding' AND details::jsonb @? '$.earlyCancellation.returns.* ? (@.batch == true && !exists (@.observed))')
		)
		ORDER BY id LIMIT $3`, after, until, EscrowMonitorPageSize, deployment.RetiredSignerKeys())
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
