package store

import (
	"context"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

// A coordinator observation has an actor and action but may have no command.
type changeOrigin struct {
	actor, action, commandID string
}

// A reader can advance its cursor to the largest committed sequence. Take the
// transaction lock after locking the affected trades and before allocating any
// sequence, so a slower commit can never appear behind that cursor. An empty
// follow-up batch skips the lock entirely.
//
// Chat, case replies and follow-ups advance the cursor without changing the
// financial revision. Keep their separate event revisions for replay.
const recordChangesSQL = `
	, ordered AS MATERIALIZED (
		SELECT pg_advisory_xact_lock(186202)
		FROM (SELECT count(*) FROM pending HAVING count(*) > 0) batch
	), recorded AS (
		INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at,actor,action,command_id,state)
		SELECT CASE WHEN revision IS NULL THEN 'chat_changed' ELSE 'trade_changed' END,
		       id,coalesce(revision,nextval('arket_v1.events_seq_seq')),
		       array_remove(ARRAY[recipient,peer],NULL),clock_timestamp(),actor,action,command_id,state
		FROM pending CROSS JOIN ordered
		RETURNING seq,occurred_at,trade_id,revision,audience
	)`

const privateHintsSQL = `
	SELECT pg_notify('arket_v1_events',array_to_string(audience,' ')) FROM recorded`

// Keep the entire set of flagged trades in the statement that locked them.
const recordFollowUpsSQL = `
	, pending AS (
		SELECT id, NULL::bigint AS revision, maker AS recipient, taker AS peer,
		       arbiter AS actor, 'escrow_follow_up' AS action, NULL::text AS command_id, state
		FROM flagged
	)` + recordChangesSQL + privateHintsSQL

// Record the private change first. Only a change to the listing also produces
// a public row and wakes the whole market. The receipt identifies the private
// change, even when the listing row receives a later sequence.
func recordTradeChange(ctx context.Context, tx pgx.Tx, previous wire.TradeState, trade *wire.Trade, origin changeOrigin) error {
	chat := origin.action == "chat"
	// An unmatched offer can never exercise its grant after withdrawal.
	// Use the original outpoint even if the next cycle reuses this trade ID.
	if !chat && trade.State == "withdrawn" && previous != "withdrawn" && trade.Details != nil {
		d, err := market.ReadDetails(*trade)
		if err != nil {
			return err
		}
		if d.OfflinePairing != nil && len(d.Locks) == 1 {
			if _, err := tx.Exec(ctx, `DELETE FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND digest=$3`,
				escrowReservationOwner, "offline-pairing:"+d.Locks[0].Txid, trade.Id); err != nil {
				return err
			}
		}
	}
	var listing *wire.Trade
	if !chat && trade.State == "listed" {
		summary, err := listingSummary(*trade)
		if err != nil {
			return err
		}
		listing = &summary
	}
	removed := !chat && previous == "listed" && listing == nil
	var sequence string
	var at time.Time
	err := tx.QueryRow(ctx, `
		WITH pending AS (
			SELECT $1::text AS id, CASE WHEN NOT $2 THEN $3::text::bigint END AS revision,
			       $4::text AS recipient, $5::text AS peer, $6::text AS actor,
			       $7::text AS action, nullif($8,'') AS command_id, $9::text AS state
		)`+recordChangesSQL+`
		, published AS (
			INSERT INTO arket_v1.events(kind,trade_id,revision,state,listing)
			SELECT 'listing_changed',trade_id,revision,CASE WHEN $10 THEN 'removed' END,$11::jsonb
			FROM recorded WHERE $10 OR $11 IS NOT NULL
			RETURNING seq
		)
		SELECT seq::text,occurred_at,pg_notify('arket_v1_events',
			CASE WHEN EXISTS(SELECT FROM published) THEN '' ELSE array_to_string(audience,' ') END)
		FROM recorded`, trade.Id, chat, trade.Revision, trade.Maker, trade.Taker,
		origin.actor, origin.action, origin.commandID, trade.State, removed, listing).Scan(&sequence, &at, nil)
	if err != nil {
		return err
	}
	if !chat {
		stamp := at.UTC().Format(time.RFC3339Nano)
		trade.EventAt, trade.EventSeq = &stamp, &sequence
	}
	return nil
}

// Only the addressed participant sees a case reply. The event carries no
// message, message ID or link to the private thread.
func recordCaseReply(ctx context.Context, tx pgx.Tx, c market.CaseThread) error {
	_, err := tx.Exec(ctx, `
		WITH pending AS (
			SELECT $1::text AS id, NULL::bigint AS revision, $2::text AS recipient,
			       NULL::text AS peer, $3::text AS actor, 'case_reply' AS action,
			       NULL::text AS command_id, 'disputed' AS state
		)`+recordChangesSQL+privateHintsSQL, c.Trade, c.Participant, c.Arbiter)
	return err
}
