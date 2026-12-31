package store

import "context"

// Recheck the live session, its grants, private audience and committed high
// water mark in one snapshot. Only the cursor and one bit leave PostgreSQL.
// Use the same source and viewer roles as TradeUpdates. Ignore superseded
// states and intermediate writes such as pair_bond before Ark observation.
func (s *Store) Notices(ctx context.Context, sessionHash, observer string, after, expires int64) (int64, bool, error) {
	var cursor int64
	var updated bool
	err := s.Pool.QueryRow(ctx, `
		WITH live AS MATERIALIZED (
			SELECT ARRAY(SELECT actor FROM arket_v1.session_actors WHERE token_hash=$1) AS actors,
			       coalesce((SELECT max(seq) FROM arket_v1.events),0) AS latest
			FROM arket_v1.sessions
			WHERE token_hash=$1 AND actor=$2 AND expires_at>now() AND to_timestamp($4::bigint)>now()
		)
		SELECT latest, latest>$3 AND EXISTS (
			SELECT FROM (
				SELECT `+noticeColumns+`
				FROM (
					SELECT ev.*, live.actors FROM arket_v1.events ev
					WHERE ev.seq>$3 AND ev.seq<=live.latest AND ev.kind<>'listing_changed' AND ev.audience && live.actors
					  AND ev.occurred_at IS NOT NULL AND ev.actor IS NOT NULL
				) e JOIN arket_v1.trades t ON t.id=e.trade_id AND t.state=e.state
			) n(action,state,occurred_at,source,role,from_maker,from_taker,latest_revision)
			WHERE `+noticeWorthy+`
		) FROM live`, sessionHash, observer, after, expires).Scan(&cursor, &updated)
	return cursor, updated, err
}

// Keep locked-session polling and browser push on the same private event policy.
const noticeColumns = updateColumns + `, e.actor=t.maker, e.actor=t.taker, e.revision=t.revision`

// Automatic pairing can advance the revision before the first poll. Alert
// the maker once for the current taker's match, even after that pairing.
const noticeWorthy = `role IS NOT NULL AND CASE
	WHEN action='match' THEN source='peer' AND from_taker AND (state='matched' OR (state='funded' AND role='buyer'))
	WHEN action='fund_manually' THEN source='platform' AND role='seller' AND state='matched' AND latest_revision
	WHEN action='chat' THEN source='peer' AND state IN ('matched','funded','payment_sent','cancelling')
	WHEN action='payout' THEN state='funded' AND ((role='buyer' AND source='you') OR (role='seller' AND source='peer'))
	WHEN action='paid' THEN source='peer' AND role='seller' AND state='payment_sent'
	WHEN action='cancel' THEN source='peer' AND state='cancelling'
	WHEN action='decline' THEN source='peer' AND state IN ('matched','funded','payment_sent')
	WHEN action IN ('cancel_early','refund') THEN source='peer' AND state='refunding'
	WHEN action='dispute' THEN source='peer' AND state='disputed'
	WHEN action IN ('case_reply','open_bitcoin','ruling') THEN source='platform' AND state='disputed'
	WHEN action='escrow_follow_up' THEN source='platform'
	WHEN action IN ('contribution_returned','return_follow_up') THEN source='platform' AND state='refunding'
	WHEN action='review' THEN source='platform' AND state IN ('disputed','refunded','withdrawn')
	WHEN action='publish' THEN state='paused'
	WHEN action='withdraw' THEN state='paused' OR (source='platform' AND state='withdrawn')
	WHEN action='maker_penalty' THEN source='platform' AND state='refunded'
	WHEN action='complete' THEN state IN ('completed','resolved','withdrawn','refunded')
		OR (state='matched' AND source='peer' AND role='buyer' AND from_maker AND latest_revision)
	ELSE false
END`
