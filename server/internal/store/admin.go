package store

import (
	"context"
	"strconv"
	"strings"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

// Operator views read existing market records. They contain neither recovery
// ciphertext nor participant-selected evidence; those use the dispute endpoint.
type AdminQuery struct {
	View    string `json:"view"`
	After   string `json:"after"`
	Filter  string `json:"filter"`
	Search  string `json:"search"`
	State   string `json:"state"`
	Action  string `json:"action"`
	From    string `json:"from"`
	Until   string `json:"until"`
	Method  string `json:"method"`
	TradeId string `json:"trade_id"`
}

func (s *Store) AdminSnapshot(ctx context.Context, q AdminQuery) (wire.AdminSnapshot, error) {
	counts := map[string]string{}
	out := wire.AdminSnapshot{Trades: []wire.Trade{}, Activity: []wire.AdminEvent{}, Counts: &counts}
	tx, err := s.Pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)
	var rows pgx.Rows
	if q.TradeId == "" {
		rows, err = tx.Query(ctx, `SELECT state,count(*)::text FROM arket_v1.trades GROUP BY state`)
		if err != nil {
			return out, err
		}
		for rows.Next() {
			var state, count string
			if err = rows.Scan(&state, &count); err != nil {
				rows.Close()
				return out, err
			}
			counts[state] = count
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return out, err
		}
	}
	search := strings.ToLower(strings.TrimSpace(q.Search))
	if q.View == "trade" {
		record, e := scanTradeRecord(tx.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1`, q.TradeId))
		if e != nil {
			return out, e
		}
		inspection := market.InspectTrade(record)
		out.Inspection = &inspection
	}
	if q.View == "activity" || q.View == "trade" {
		var cursor int64
		if q.After != "" {
			cursor, _ = strconv.ParseInt(q.After, 10, 64)
		}
		// Listing hints duplicate the same committed command's trade event.
		// This is an operator timeline, not the participant notification stream.
		searchWhere := `($2='' OR strpos(lower(e.trade_id),$2)>0 OR strpos(lower(e.actor),$2)>0 OR strpos(lower(e.command_id),$2)>0)`
		if market.ValidKey(search) {
			searchWhere = `e.actor=$2`
		}
		rows, err = tx.Query(ctx, `SELECT e.seq::text,e.kind,e.trade_id,e.revision::text,e.occurred_at,e.actor,e.action,e.command_id,e.state,
 CASE WHEN e.actor=t.maker THEN t.maker_role WHEN e.actor=t.taker THEN CASE WHEN t.maker_role='buyer' THEN 'seller' ELSE 'buyer' END WHEN e.actor<>ALL(e.audience) THEN 'arbiter' END
 FROM arket_v1.events e JOIN arket_v1.trades t ON t.id=e.trade_id
 WHERE e.kind<>'listing_changed' AND NOT (e.kind='chat_changed' AND e.audience IS NOT NULL AND e.action IS NULL)
 AND ($1::bigint=0 OR e.seq<$1)
 AND `+searchWhere+`
 AND ($7='' OR e.trade_id=$7)
 AND ($3='' OR e.action=$3) AND ($4='' OR e.state=$4)
 AND ($5='' OR e.occurred_at>=NULLIF($5,'')::timestamptz) AND ($6='' OR e.occurred_at<NULLIF($6,'')::timestamptz)
 ORDER BY e.seq DESC LIMIT 51`, cursor, search, q.Action, q.State, q.From, q.Until, q.TradeId)
		if err != nil {
			return out, err
		}
		defer rows.Close()
		for rows.Next() {
			var e wire.AdminEvent
			var at *time.Time
			if err = rows.Scan(&e.Seq, &e.Kind, &e.TradeId, &e.Revision, &at, &e.Actor, &e.Action, &e.CommandId, &e.State, &e.ActorRole); err != nil {
				return out, err
			}
			if at != nil {
				value := at.UTC().Format(time.RFC3339Nano)
				e.At = &value
			}
			out.Activity = append(out.Activity, e)
		}
		if len(out.Activity) > 50 {
			next := out.Activity[49].Seq
			out.Next = &next
			out.Activity = out.Activity[:50]
		}
	} else {
		where := `id>$1 AND ($2='' OR state=$2) AND ($3='' OR strpos(lower(id),$3)>0 OR strpos(lower(maker),$3)>0 OR strpos(lower(taker),$3)>0)`
		if q.View == "disputes" {
			where += ` AND state IN ('disputed','adjudicating','resolved')`
		}
		if q.Filter == "open" {
			where += ` AND state NOT IN ('completed','withdrawn','refunded','resolved')`
		}
		rows, err = tx.Query(ctx, `SELECT `+tradeSummary+` FROM arket_v1.trades WHERE `+where+` ORDER BY id LIMIT 51`, q.After, q.State, search)
		if err != nil {
			return out, err
		}
		defer rows.Close()
		for rows.Next() {
			t, e := scanTrade(rows)
			if e != nil {
				return out, e
			}
			out.Trades = append(out.Trades, t)
		}
		if len(out.Trades) > 50 {
			next := out.Trades[49].Id
			out.Next = &next
			out.Trades = out.Trades[:50]
		}
	}
	if rows != nil {
		rows.Close()
		if err = rows.Err(); err != nil {
			return out, err
		}
	}
	if q.View == "disputes" {
		ids := make([]string, 0, len(out.Trades))
		for _, t := range out.Trades {
			if t.State == "disputed" {
				ids = append(ids, t.Id)
			}
		}
		if len(ids) > 0 {
			// Only include roles for the current page. A trader's last message
			// counts as awaiting a reply until the arbiter answers or rules.
			rows, err = tx.Query(ctx, `WITH tails AS MATERIALIZED (
 SELECT DISTINCT ON (trade_id,dispute_id,participant) trade_id,dispute_id,participant,author
 FROM arket_v1.case_chat WHERE trade_id=ANY($1::text[])
 ORDER BY trade_id,dispute_id,participant,ordinal DESC)
 SELECT t.id, CASE WHEN c.participant=t.maker THEN t.maker_role
   WHEN t.maker_role='buyer' THEN 'seller' ELSE 'buyer' END
 FROM tails c JOIN arket_v1.trades t ON t.id=c.trade_id
 WHERE c.author='trader' AND c.participant IN (t.maker,t.taker)
 AND c.dispute_id=t.details::jsonb#>>'{dispute,command,command_id}'
 AND NOT (t.details::jsonb ?| ARRAY['ruling','priorRuling'])`, ids)
			if err != nil {
				return out, err
			}
			defer rows.Close()
			waiting := map[string][]string{}
			for rows.Next() {
				var id, role string
				if err := rows.Scan(&id, &role); err != nil {
					return out, err
				}
				waiting[id] = append(waiting[id], role)
			}
			if err := rows.Err(); err != nil {
				return out, err
			}
			if len(waiting) > 0 {
				out.AwaitingReplies = &waiting
			}
		}
	}
	return out, tx.Commit(ctx)
}
