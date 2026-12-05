package store

import (
	"context"
	"log/slog"
	"time"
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
		       details::jsonb->>'arbiter','escrow_follow_up',state FROM flagged RETURNING 1
		)
		SELECT pg_notify('arket_v1_events','') WHERE EXISTS (SELECT 1 FROM events)`, now)
	return err
}

func (s *Store) MonitorEscrow(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		run, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := s.FlagEscrowFollowUps(run, time.Now().Unix())
		cancel()
		if err != nil && ctx.Err() == nil {
			slog.Warn("Could not flag escrow follow-ups", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
