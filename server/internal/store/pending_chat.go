package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

// The trade lock serializes both stores. Charge the same conversation budget
// and keep command IDs unique even across different actors and delivery times.
func commitChat(ctx context.Context, tx pgx.Tx, t wire.Trade, d market.TradeDetails, signed wire.SignedTradeCommand) (Result, error) {
	c := signed.Command
	encoded, err := json.Marshal(signed)
	if err != nil {
		return Result{}, err
	}
	var used int
	var duplicate bool
	var at time.Time
	err = tx.QueryRow(ctx, `
		SELECT coalesce(sum(octet_length(message::text)),0)+octet_length($3::jsonb::text),
		       coalesce(bool_or(command_id=$2),false), greatest(clock_timestamp(),max(created_at)+interval '1 microsecond')
		FROM (SELECT command_id,message,created_at FROM arket_v1.trade_chat WHERE trade_id=$1
		      UNION ALL
		      SELECT command_id,message,created_at FROM arket_v1.pending_chat WHERE trade_id=$1) messages`,
		t.Id, c.CommandId, encoded).Scan(&used, &duplicate, &at)
	if err != nil {
		return Result{}, err
	}
	if duplicate {
		return result(409, wire.Failure{Code: "chat_closed", Message: "Message ID already used."}), nil
	}
	if used > 524288 {
		return commitTradeResult(ctx, tx, c, result(409, wire.Failure{Code: "chat_full", Message: "This conversation has reached its size limit. Existing messages remain available; use your dispute statement if you need help."}), "")
	}

	// CheckLockedTrade admitted only an explicit, generation-bound hold here.
	if t.State == "matched" && market.Role(t, c.Actor) == "seller" {
		_, err = tx.Exec(ctx, `INSERT INTO arket_v1.pending_chat(trade_id,command_id,message,created_at,expires_at)
			VALUES ($1,$2,$3,$4,$5)`, t.Id, c.CommandId, encoded, at, d.FundingDeadline)
	} else {
		_, err = tx.Exec(ctx, `INSERT INTO arket_v1.trade_chat(trade_id,command_id,message,created_at)
			VALUES ($1,$2,$3,$4)`, t.Id, c.CommandId, encoded, at)
		if err == nil {
			err = recordTradeChange(ctx, tx, t.State, &t, changeOrigin{actor: c.Actor, action: "chat", commandID: c.CommandId})
		}
	}
	if err != nil {
		return Result{}, err
	}
	view, err := participantView(t, []string{c.Actor})
	if err != nil {
		return Result{}, err
	}
	return commitTradeResult(ctx, tx, c, result(200, wire.Receipt{CommandId: c.CommandId, Trade: view}), "")
}

// Leave matched exactly once per batch. Only the verified payout transition
// can publish held messages. Append them after all visible replies so a peer
// with an incremental cursor cannot miss a message composed before that cursor.
func finishHeldChat(ctx context.Context, tx pgx.Tx, next wire.Trade, action wire.TradeCommandAction, now int64) error {
	if action != "payout" || next.State != "funded" {
		_, err := tx.Exec(ctx, `DELETE FROM arket_v1.pending_chat WHERE trade_id=$1`, next.Id)
		return err
	}
	var origin changeOrigin
	err := tx.QueryRow(ctx, `WITH held AS (
		DELETE FROM arket_v1.pending_chat WHERE trade_id=$1 RETURNING *
	), published AS (
		INSERT INTO arket_v1.trade_chat(trade_id,command_id,message,created_at)
		SELECT trade_id,command_id,message,
			greatest(statement_timestamp(),(SELECT max(created_at) FROM arket_v1.trade_chat WHERE trade_id=$1))
			+ row_number() OVER (ORDER BY created_at,command_id)*interval '1 microsecond'
		FROM held WHERE expires_at>$2 RETURNING command_id,message,created_at
	) SELECT message#>>'{command,actor}',command_id FROM published ORDER BY created_at DESC LIMIT 1`,
		next.Id, now).Scan(&origin.actor, &origin.commandID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	origin.action = "chat"
	return recordTradeChange(ctx, tx, next.State, &next, origin)
}
