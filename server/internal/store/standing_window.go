package store

import (
	"context"
	"encoding/json"
	"errors"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

var errStandingWindow = errors.New("standing window does not admit this operation")

type standingOutcome int16

const (
	standingForfeit  standingOutcome = -1
	standingPreserve standingOutcome = 0
	standingEarn     standingOutcome = 1
)

// Standing accounting runs inside the existing command transaction. Callers
// lock trade rows first, then window rows in key order; closing a window never
// locks trade rows. Participation is retained as the once-only outcome fence.
func lockStandingWindow(ctx context.Context, tx pgx.Tx, key string) (count int, closed bool, err error) {
	err = tx.QueryRow(ctx, `SELECT count,closed FROM arket_v1.standing_windows WHERE window_key=$1 FOR UPDATE`, key).Scan(&count, &closed)
	return
}

func openStandingWindow(ctx context.Context, tx pgx.Tx, key string, count int) error {
	// A replacement pass redemption (or explicit New admission) must be in
	// this same transaction. A duplicate key cannot reinitialize standing.
	if !market.ValidKey(key) || count < 0 || count > market.StandingKeyCount {
		return errStandingWindow
	}
	tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.standing_windows(window_key,count) VALUES($1,$2) ON CONFLICT DO NOTHING`, key, count)
	if err == nil && tag.RowsAffected() != 1 {
		return errStandingWindow
	}
	return err
}

func admitStandingWindowTrade(ctx context.Context, tx pgx.Tx, key, trade, actor, operation, writerKey string) (int, error) {
	count, closed, err := lockStandingWindow(ctx, tx, key)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && closed {
		return 0, errStandingWindow
	}
	if err != nil {
		return 0, err
	}
	tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.standing_window_trades(trade_id,actor,window_key,operation,writer_key) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, trade, actor, key, operation, writerKey)
	if err == nil && tag.RowsAffected() == 0 {
		var exact bool
		err = tx.QueryRow(ctx, `SELECT window_key=$3 AND operation=$4 AND writer_key=$5 AND outcome IS NULL FROM arket_v1.standing_window_trades WHERE trade_id=$1 AND actor=$2`, trade, actor, key, operation, writerKey).Scan(&exact)
		if err == nil && !exact {
			return 0, errStandingWindow
		}
	}
	return count, err
}

func finishStandingWindowTrade(ctx context.Context, tx pgx.Tx, key, trade, actor string, outcome standingOutcome) error {
	if _, _, err := lockStandingWindow(ctx, tx, key); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `UPDATE arket_v1.standing_window_trades SET outcome=$4 WHERE trade_id=$1 AND actor=$2 AND window_key=$3 AND outcome IS NULL`, trade, actor, key, outcome)
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE arket_v1.standing_windows SET revision=revision+1,count=CASE WHEN $2=-1 THEN 0 WHEN $2=1 THEN LEAST(count+1,$3) ELSE count END WHERE window_key=$1`, key, outcome, market.StandingKeyCount)
	return err
}

// Admit a scoped maker contribution or exact prepared take. The proof has
// already authenticated the persona at the coordinator; the SQL lock owns
// the open/join race and any original pass redemption.
func reserveStandingWindow(ctx context.Context, tx pgx.Tx, c wire.TradeCommand, proof market.StandingWindowProof, preparingTake bool) (int, error) {
	var payload market.TradePayload
	if json.Unmarshal([]byte(c.Payload), &payload) != nil {
		return 0, errStandingWindow
	}
	operation := payload.Operation
	if c.Action == "publish" && len(payload.Locks) > 0 {
		operation = payload.Locks[0].Txid
	}
	if !market.ValidKey(operation) {
		return 0, errStandingWindow
	}
	var existing string
	err := tx.QueryRow(ctx, `SELECT window_key FROM arket_v1.standing_window_trades WHERE trade_id=$1 AND actor=$2 AND outcome IS NULL`, c.TradeId, c.Actor).Scan(&existing)
	if err == nil {
		if existing != proof.Key {
			return 0, errStandingWindow
		}
		return admitStandingWindowTrade(ctx, tx, proof.Key, c.TradeId, c.Actor, operation, proof.WriterKey)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}
	// Funded commands must finish the original reservation, not create
	// standing after an SDK effect. PrepareTake reserves before spending.
	if c.Action == "publish" || c.Action == "match" && !preparingTake {
		return 0, errStandingWindow
	}
	if proof.Purpose == "open" {
		// Serialize creation even when the row does not exist yet.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,3))`, proof.Key); err != nil {
			return 0, err
		}
		// An opening reply can be lost. The same authenticated window key can
		// attach another trade without trying to redeem its pass again.
		if _, closed, err := lockStandingWindow(ctx, tx, proof.Key); err == nil {
			if closed {
				return 0, errStandingWindow
			}
			return admitStandingWindowTrade(ctx, tx, proof.Key, c.TradeId, c.Actor, operation, proof.WriterKey)
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return 0, err
		}
		p := proof.Initial
		if !p.DeclaresNew() && !p.PresentsPass() {
			return 0, errStandingWindow
		}
		if err := openStandingWindow(ctx, tx, proof.Key, p.Count); err != nil {
			return 0, err
		}
		if p.PresentsPass() {
			ok, err := lockStandingPass(ctx, tx, p.Serial, c)
			if err != nil {
				return 0, err
			}
			if !ok {
				return 0, errStandingWindow
			}
			tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.standing_spent(serial,trade_id,actor,count) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, p.Serial, c.TradeId, c.Actor, p.Count)
			if err != nil {
				return 0, err
			}
			if tag.RowsAffected() != 1 {
				return 0, errStandingWindow
			}
		}
	} else if proof.Purpose != "join" {
		return 0, errStandingWindow
	}
	return admitStandingWindowTrade(ctx, tx, proof.Key, c.TradeId, c.Actor, operation, proof.WriterKey)
}

// The writer already proved this exact authorization was never dispatched
// and has retired it permanently. This releases only standing; it neither
// removes signed trade records nor weakens a financial exclusion.
func retireUndispatchedStanding(ctx context.Context, tx pgx.Tx, c wire.WriterCommand) error {
	if c.Scope == nil {
		return nil
	}
	var key string
	err := tx.QueryRow(ctx, `SELECT window_key FROM arket_v1.standing_window_trades WHERE trade_id=$1 AND actor=$2 AND operation=$3 AND writer_key=$4 AND outcome IS NULL`, c.Scope.TradeId, c.Scope.Actor, c.OperationId, market.WriterKey(c)).Scan(&key)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return finishStandingWindowTrade(ctx, tx, key, c.Scope.TradeId, c.Scope.Actor, standingPreserve)
}

// Run only for a committed outcome, including an independently observed early
// return. Read both participants' window keys in one order so two simultaneous
// trades between the same windows cannot acquire those locks in opposite order.
func applyStandingWindowOutcomes(ctx context.Context, tx pgx.Tx, trade wire.Trade) error {
	switch trade.State {
	case "completed", "withdrawn", "refunded", "resolved", "refunding":
	default:
		return nil
	}
	type participation struct{ key, actor string }
	actors := []string{trade.Maker}
	if trade.Taker != nil {
		actors = append(actors, *trade.Taker)
	}
	rows, err := tx.Query(ctx, `SELECT window_key,actor FROM arket_v1.standing_window_trades WHERE trade_id=$1 AND actor=ANY($2::text[]) AND outcome IS NULL ORDER BY window_key,actor`, trade.Id, actors)
	if err != nil {
		return err
	}
	participants, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (p participation, err error) {
		err = row.Scan(&p.key, &p.actor)
		return
	})
	if err != nil || len(participants) == 0 {
		return err
	}
	d, err := market.ReadDetails(trade)
	if err != nil {
		return err
	}
	for _, p := range participants {
		if trade.State == "refunding" && (d.Outcome != "early_refund" || d.EarlyCancellation == nil || d.EarlyCancellation.Returns[p.actor].Observed == "") {
			continue
		}
		outcome := standingPreserve
		if trade.State == "completed" {
			outcome = standingEarn
		} else if market.StandingDisputeLoss(trade, d, p.actor) {
			outcome = standingForfeit
		}
		if err := finishStandingWindowTrade(ctx, tx, p.key, trade.Id, p.actor, outcome); err != nil {
			return err
		}
	}
	return nil
}

type StandingCloseAuthorization struct {
	Proof   market.StandingWindowProof
	Archive *wire.CoordinatorRecovery
}

type StandingClosure struct {
	Archive   wire.StoredCoordinatorRecovery `json:"archive"`
	Command   string                         `json:"command"`
	Count     int                            `json:"count"`
	Signature string                         `json:"signature,omitempty"`
}

type StandingWindowStatus struct {
	Closure  *StandingClosure `json:"closure,omitempty"`
	Count    int              `json:"count"`
	Revision string           `json:"revision"`
	Ready    bool             `json:"ready"`
	Closed   bool             `json:"closed"`
}

// Only the granted trade persona can project its own standing window. This
// returns no window identifier, membership list or counterparty information.
func (s *Store) StandingStatus(ctx context.Context, trade, actor, key string) (*StandingWindowStatus, error) {
	return s.standingStatus(ctx, trade, actor, key, true)
}

func (s *Store) standingStatus(ctx context.Context, trade, actor, key string, reconcile bool) (*StandingWindowStatus, error) {
	var v StandingWindowStatus
	var archive, receipt []byte
	err := s.Pool.QueryRow(ctx, `SELECT w.count,w.revision::text,w.closed,
 NOT EXISTS(SELECT 1 FROM arket_v1.standing_window_trades p WHERE p.window_key=w.window_key AND p.outcome IS NULL), r.result,c.result
FROM (SELECT trade_id,actor,window_key FROM arket_v1.standing_window_trades WHERE trade_id=$1 AND actor=$2 AND window_key=$3
 UNION SELECT trade_id,maker,standing_window FROM arket_v1.offer_cycles WHERE trade_id=$1 AND maker=$2 AND standing_window=$3) m JOIN arket_v1.standing_windows w USING(window_key)
LEFT JOIN arket_v1.commands r ON r.actor=w.close_account AND r.command_id=w.close_archive AND r.status=202
LEFT JOIN arket_v1.commands c ON c.actor=w.close_actor AND c.command_id=w.close_command AND c.status=200
WHERE m.trade_id=$1 AND m.actor=$2 AND m.window_key=$3`, trade, actor, key).Scan(&v.Count, &v.Revision, &v.Closed, &v.Ready, &archive, &receipt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	// Older batch commits could leave an observed participant outstanding.
	// Only reconcile after authenticating membership, never on startup.
	if reconcile && !v.Closed && !v.Ready {
		changed, err := s.reconcileBatchReturns(ctx, key)
		if err != nil {
			return nil, err
		}
		if changed {
			return s.standingStatus(ctx, trade, actor, key, false)
		}
	}
	if v.Closed && len(archive) > 0 && len(receipt) > 0 {
		var closure StandingClosure
		if err := json.Unmarshal(archive, &closure.Archive); err != nil {
			return nil, err
		}
		var accepted wire.Receipt
		if err := json.Unmarshal(receipt, &accepted); err != nil {
			return nil, err
		}
		closure.Command = accepted.CommandId
		if accepted.Standing != nil {
			closure.Count = accepted.Standing.Count
			closure.Signature = accepted.Standing.Signature
		}
		v.Closure = &closure
	}
	return &v, nil
}

// Mark a quiescent window closed only in the transaction that issues and
// stores the exact blind-pass receipt. A stale count cannot close the window.
func closeStandingWindow(ctx context.Context, tx pgx.Tx, key string, expectedCount int) error {
	count, closed, err := lockStandingWindow(ctx, tx, key)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && (closed || count != expectedCount) {
		return errStandingWindow
	}
	if err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `UPDATE arket_v1.standing_windows SET closed=true WHERE window_key=$1 AND NOT EXISTS (SELECT 1 FROM arket_v1.standing_window_trades WHERE window_key=$1 AND outcome IS NULL)`, key)
	if err == nil && tag.RowsAffected() != 1 {
		return errStandingWindow
	}
	return err
}

func (s *Store) reconcileBatchReturns(ctx context.Context, key string) (bool, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	// Lock matching trades in order before taking the single window lock.
	rows, err := tx.Query(ctx, `SELECT t.id,p.actor FROM arket_v1.standing_window_trades p
 JOIN arket_v1.trades t ON t.id=p.trade_id
 WHERE p.window_key=$1 AND p.outcome IS NULL AND t.state='refunding'
 AND p.actor IN (t.maker,t.taker) AND t.details::jsonb->>'outcome'='early_refund'
 AND t.details::jsonb#>>ARRAY['earlyCancellation','returns',p.actor,'batch']='true'
 AND t.details::jsonb#>>ARRAY['earlyCancellation','returns',p.actor,'observed'] <> ''
 ORDER BY t.id FOR UPDATE OF t`, key)
	if err != nil {
		return false, err
	}
	type participant struct{ trade, actor string }
	pending, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (p participant, err error) {
		err = row.Scan(&p.trade, &p.actor)
		return
	})
	if err != nil || len(pending) == 0 {
		return false, err
	}
	for _, p := range pending {
		if err = finishStandingWindowTrade(ctx, tx, key, p.trade, p.actor, standingPreserve); err != nil {
			return false, err
		}
	}
	return true, tx.Commit(ctx)
}
