package store

import (
	"context"

	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

const chatParticipants = `id=$1 AND taker IS NOT NULL AND $2 IN (maker,taker)
	AND state IN ('matched','funded','payment_sent','cancelling')`

// Use one snapshot across release of a queued message. Read receipts can
// concern an earlier page even when the requested suffix is empty.
func (s *Store) ChatStatus(ctx context.Context, id, actor, after string) (wire.ChatPage, error) {
	var page wire.ChatPage
	err := s.Pool.QueryRow(ctx, `
		WITH anchor AS (
			SELECT created_at,command_id FROM arket_v1.trade_chat WHERE trade_id=$1 AND command_id=$3
		), recent AS (
			SELECT created_at,command_id,message FROM arket_v1.trade_chat WHERE trade_id=$1
			AND (NOT EXISTS (SELECT FROM anchor) OR (created_at,command_id) > (SELECT * FROM anchor))
			ORDER BY created_at DESC,command_id DESC LIMIT CASE WHEN $3='' THEN 100 END
		), seen AS (
			SELECT command_id,created_at,message#>>'{command,actor}' AS sender
			FROM arket_v1.trade_chat WHERE trade_id=$1 AND seen
		)
		SELECT coalesce((SELECT json_agg(message ORDER BY created_at,command_id) FROM recent),'[]'),
		  coalesce((SELECT json_agg(message ORDER BY created_at,command_id) FROM arket_v1.pending_chat
			WHERE trade_id=$1 AND message#>>'{command,actor}'=$2
			AND state='matched' AND expires_at>extract(epoch FROM statement_timestamp())),'[]'),
		  ARRAY(SELECT command_id FROM seen WHERE sender=$2 ORDER BY created_at,command_id),
		  ARRAY(SELECT command_id FROM seen WHERE sender<>$2 ORDER BY created_at,command_id)
		FROM arket_v1.trades WHERE `+chatParticipants, id, actor, after).
		Scan(&page.Messages, &page.Pending, &page.Read, &page.Seen)
	return page, err
}

// A visible message does not prove that earlier messages were on screen.
// Accept exact peer IDs only. Serialize with transcript freezing and wake
// only the sender, without producing a trade update or notification.
func (s *Store) MarkChatSeen(ctx context.Context, id, actor string, ids []string) error {
	var accepted bool
	err := s.Pool.QueryRow(ctx, `
		WITH room AS MATERIALIZED (
			SELECT CASE WHEN maker=$2 THEN taker ELSE maker END AS sender
			FROM arket_v1.trades WHERE `+chatParticipants+` FOR UPDATE
		), allowed AS (
			SELECT sender FROM room WHERE cardinality($3::text[]) = (
				SELECT count(*) FROM arket_v1.trade_chat WHERE trade_id=$1 AND command_id=ANY($3)
				AND message#>>'{command,actor}'=sender)
		), marked AS (
			UPDATE arket_v1.trade_chat SET seen=true FROM allowed
			WHERE trade_id=$1 AND command_id=ANY($3) AND NOT seen RETURNING sender
		), pending AS (
			SELECT $1::text AS id, NULL::bigint AS revision, sender AS recipient,
				NULL::text AS peer, NULL::text AS actor, NULL::text AS action,
				NULL::text AS command_id, NULL::text AS state
			FROM marked LIMIT 1
		)`+recordChangesSQL+`
		SELECT EXISTS (SELECT FROM allowed), (`+privateHintsSQL+`)`, id, actor, ids).Scan(&accepted, nil)
	if err == nil && !accepted {
		return pgx.ErrNoRows
	}
	return err
}
