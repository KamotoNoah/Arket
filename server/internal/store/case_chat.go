package store

import (
	"context"
	"errors"

	"arket/server/internal/market"
	"github.com/jackc/pgx/v5"
)

var (
	ErrCaseChatClosed   = errors.New("the arbiter has already ruled")
	ErrCaseChatFull     = errors.New("case message limit reached")
	ErrCaseChatCursor   = errors.New("unknown case cursor")
	ErrCaseChatConflict = errors.New("message id reused")
)

type CasePage struct {
	Messages []market.CaseMessage `json:"messages"`
	Closed   bool                 `json:"closed"`
	ChatKey  string               `json:"-"` // participant public key for Amber only
}

// CaseChatHeads can be read through the pool for review or in the ruling
// transaction, after the same trade row has been locked as for an append.
func CaseChatHeads(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, trade, dispute string) (map[string]string, error) {
	rows, err := q.Query(ctx, `SELECT DISTINCT ON (participant) participant,message_id FROM arket_v1.case_chat
        WHERE trade_id=$1 AND dispute_id=$2 ORDER BY participant,ordinal DESC`, trade, dispute)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	heads := map[string]string{}
	for rows.Next() {
		var actor, id string
		if err := rows.Scan(&actor, &id); err != nil {
			return nil, err
		}
		heads[actor] = id
	}
	return heads, rows.Err()
}

// CaseChat never writes a trade, receipt or frozen transcript. Each
// append is serialized against both a concurrent send and the first ruling.
// prepare performs local cryptography only. On retry it checks the original
// message, since a fresh NIP-44 encryption uses a different nonce.
func (s *Store) CaseChat(ctx context.Context, c market.CaseThread, after, id string,
	prepare func(peer string, old *market.CaseMessage) (market.CaseMessage, error)) (CasePage, error) {
	var page CasePage
	var notify bool
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return page, err
	}
	defer tx.Rollback(ctx)
	// Polling projects only the participant's public chat key and open/closed
	// status. Avoid pulling potentially multi-megabyte evidence or payout
	// bundles into the application on each read.
	query := `WITH thread AS MATERIALIZED (
        SELECT state,maker,taker,details::jsonb AS d FROM arket_v1.trades
        WHERE id=$1 AND (maker=$2 OR taker=$2) AND state IN ('disputed','adjudicating','resolved')`
	if prepare != nil {
		query += " FOR UPDATE"
	}
	query += `)
        SELECT CASE WHEN maker=$2 THEN d#>>'{maker,chat}' ELSE d#>>'{taker,chat}' END,
            state<>'disputed' OR d ? 'ruling' OR d ? 'priorRuling'
        FROM thread WHERE d->>'arbiter'=$3 AND d#>>'{dispute,command,command_id}'=$4
        AND maker=d#>>'{maker,actor}' AND taker=d#>>'{taker,actor}'
        AND d#>>'{maker,chat}' <> d#>>'{taker,chat}'`
	err = tx.QueryRow(ctx, query, c.Trade, c.Participant, c.Arbiter, c.Dispute).Scan(&page.ChatKey, &page.Closed)
	if err != nil {
		return page, err
	}
	var cursor int
	if after != "" {
		err = tx.QueryRow(ctx, `SELECT ordinal FROM arket_v1.case_chat WHERE trade_id=$1 AND dispute_id=$2
            AND participant=$3 AND message_id=$4`, c.Trade, c.Dispute, c.Participant, after).Scan(&cursor)
		if errors.Is(err, pgx.ErrNoRows) {
			return page, ErrCaseChatCursor
		}
		if err != nil {
			return page, err
		}
	}
	if prepare != nil {
		old := market.CaseMessage{ID: id}
		err = tx.QueryRow(ctx, `SELECT author,cipher,signature FROM arket_v1.case_chat WHERE trade_id=$1
            AND dispute_id=$2 AND participant=$3 AND message_id=$4`, c.Trade, c.Dispute, c.Participant, id).
			Scan(&old.Author, &old.Cipher, &old.Signature)
		switch {
		case err == nil:
			if _, err := prepare(page.ChatKey, &old); err != nil {
				return page, err
			}
		case errors.Is(err, pgx.ErrNoRows):
			if page.Closed {
				return page, ErrCaseChatClosed
			}
			m, err := prepare(page.ChatKey, nil)
			if err != nil {
				return page, err
			}
			// Both authors have their own quota. One cannot crowd out a reply.
			tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.case_chat
                (trade_id,dispute_id,participant,ordinal,message_id,author,cipher,signature)
                SELECT $1,$2,$3,count(*)+1,$4,$5,$6,$7 FROM arket_v1.case_chat
                WHERE trade_id=$1 AND dispute_id=$2 AND participant=$3 HAVING count(*) FILTER (WHERE author=$5)<100`,
				c.Trade, c.Dispute, c.Participant, m.ID, m.Author, m.Cipher, m.Signature)
			if err != nil {
				return page, err
			}
			if tag.RowsAffected() == 0 {
				return page, ErrCaseChatFull
			}
			notify = m.Author == "arbiter"
		default:
			return page, err
		}
	}
	rows, err := tx.Query(ctx, `SELECT message_id, author, cipher, signature, created_at FROM arket_v1.case_chat
        WHERE trade_id=$1 AND dispute_id=$2 AND participant=$3 AND (ordinal>$4 OR message_id=$5) ORDER BY ordinal`,
		c.Trade, c.Dispute, c.Participant, cursor, id)
	if err != nil {
		return page, err
	}
	page.Messages, err = pgx.CollectRows(rows, pgx.RowToStructByPos[market.CaseMessage])
	if err != nil {
		return page, err
	}
	if notify {
		// Like an escrow reminder, this advances only the change cursor.
		// Only the addressed participant sees the hint. Never include the
		// message, its ID or a link to the private thread in the event.
		if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(186202)`); err != nil {
			return page, err
		}
		_, err = tx.Exec(ctx, `WITH pending AS (
            INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at,actor,action,state)
            VALUES ('chat_changed',$1,nextval('arket_v1.events_seq_seq'),ARRAY[$2::text],clock_timestamp(),$3,'case_reply','disputed')
            RETURNING audience
        ) SELECT pg_notify('arket_v1_events',array_to_string(audience,' ')) FROM pending`, c.Trade, c.Participant, c.Arbiter)
		if err != nil {
			return page, err
		}
	}
	return page, tx.Commit(ctx)
}
