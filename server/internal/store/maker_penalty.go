package store

import (
	"context"
	"errors"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

// A platform withdrawal to paused means a confirmed sweep needs the maker's
// batch signature. Key it to this exact revision so an ordinary pause or a
// later offer generation remains eligible. The event and state commit together.
const pendingExpiredOffer = `state IN ('listed','paused') AND taker IS NULL
	AND (state='listed' OR NOT EXISTS (
		SELECT 1 FROM arket_v1.events e WHERE e.trade_id=trades.id AND e.revision=trades.revision
			AND e.kind='trade_changed' AND e.action='withdraw' AND e.state='paused' AND e.command_id IS NULL))`

func (s *Store) DueMakerPenalties(ctx context.Context, after string, now int64) ([]string, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id FROM arket_v1.trades WHERE id>$1 AND (
		(state='refunding' AND (details::jsonb#>>'{earlyCancellation,penalty,at}')::bigint <= $2
			AND details::jsonb#>>'{earlyCancellation,penalty,observed}' IS NULL
			AND coalesce((details::jsonb#>>'{earlyCancellation,penalty,timelockRetryAt}')::bigint,0) <= $2)
		OR (state='withdrawing' AND (details::jsonb#>>'{expiryReturn,at}')::bigint <= $2
			AND coalesce((details::jsonb#>>'{expiryReturn,timelockRetryAt}')::bigint,0) <= $2)
		OR (state='draft' AND details::jsonb->'rollover' IS NOT NULL)
		OR (`+pendingExpiredOffer+` AND (details::jsonb->>'publicUntil')::bigint BETWEEN 1 AND $2
			AND (details::jsonb->>'latestMatchAt')::bigint+(details::jsonb#>>'{directFunding,fundingWindow}')::bigint <= $2)
	) ORDER BY id LIMIT $3`, after, now, EscrowMonitorPageSize)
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

// A concurrent taker return can advance the revision while the operator is
// responding. Reload under the row lock and change only the same penalty.
func (s *Store) SaveMakerPenalty(ctx context.Context, id, operation, final string, observed bool) error {
	return s.saveMakerPenalty(ctx, id, operation, penaltyUpdate{final: final, observed: observed})
}

// Serialize registration and sweep recovery for the reserved maker bond.
// A monitor must never clear the reservation while another submits it.
func (s *Store) RegisterExpiredReturn(ctx context.Context, id, operation string, register func() (checkpoint string, swept bool, err error)) error {
	return s.saveMakerPenalty(ctx, id, operation, penaltyUpdate{register: register})
}

// SetMakerTimelockRetry records only an operator wait for the current step.
// A delayed reply cannot postpone another monitor's progress.
func (s *Store) SetMakerTimelockRetry(ctx context.Context, id string, current *market.MakerPenalty, retryAt int64) error {
	return s.saveMakerPenalty(ctx, id, current.Operation, penaltyUpdate{current: current, retryAt: retryAt})
}

type penaltyUpdate struct {
	final    string
	observed bool
	register func() (string, bool, error)
	current  *market.MakerPenalty
	retryAt  int64
}

func (s *Store) saveMakerPenalty(ctx context.Context, id, operation string, update penaltyUpdate) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	t, err := scanTrade(tx.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1 FOR UPDATE`, id))
	if err != nil {
		return err
	}
	d, err := market.ReadDetails(t)
	if err != nil {
		return err
	}
	p := d.ExpiryReturn
	previous := t.State
	action := "withdraw"
	if p != nil {
		if t.State != "withdrawing" && t.State != "withdrawn" || t.Taker != nil {
			return errors.New("expiry return changed")
		}
	} else if d.EarlyCancellation == nil || d.EarlyCancellation.Penalty == nil || t.Taker == nil {
		return errors.New("missing timeout claim")
	} else {
		p = d.EarlyCancellation.Penalty
		action = "maker_penalty"
	}
	if p.Operation != operation {
		return errors.New("penalty transaction changed")
	}
	if p.Observed {
		return nil
	}
	if current := update.current; current != nil {
		if p.At != current.At || p.FinalCheckpoint != current.FinalCheckpoint || p.TimelockRetryAt != current.TimelockRetryAt {
			return nil
		}
	} else if !update.observed && p.FinalCheckpoint != "" {
		return nil
	} else if update.register != nil {
		if d.ExpiryReturn == nil || t.State != "withdrawing" || d.Outcome != "withdrawal" || d.ReleaseConsent != nil || d.Released != nil {
			return errors.New("expired return reservation changed")
		}
		checkpoint, swept, err := update.register()
		if err != nil {
			return err
		}
		if swept == (checkpoint != "") {
			return errors.New("expected one expired return result")
		}
		if swept {
			// The maker can now authorize the exact batch withdrawal. Keep
			// the expired listing off the order book.
			t.State, d.Outcome, d.ExpiryReturn = "paused", "", nil
		} else {
			p.FinalCheckpoint = checkpoint
		}
	} else if update.observed {
		p.Observed = true
		if d.ExpiryReturn != nil {
			t.State = "withdrawn"
		} else if d.EarlyCancellation.Returns[*t.Taker].Observed != "" {
			t.State = "refunded"
		}
	} else {
		p.FinalCheckpoint = update.final
	}
	rescheduled := p.TimelockRetryAt != 0 && update.retryAt != 0
	p.TimelockRetryAt = update.retryAt
	market.PutDetails(&t, d)
	if rescheduled {
		// Wake the traders on entry and exit only. Moving the next probe
		// must not invalidate in-flight commands or create notifications.
		if _, err = tx.Exec(ctx, `UPDATE arket_v1.trades SET details=$2 WHERE id=$1`, id, t.Details); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	if err = tx.QueryRow(ctx, `UPDATE arket_v1.trades SET state=$2,details=$3,revision=revision+1 WHERE id=$1 RETURNING revision::text`, id, t.State, t.Details).Scan(&t.Revision); err != nil {
		return err
	}
	if p.Observed && (t.State == "refunded" || t.State == "withdrawn") {
		if err = applyStandingWindowOutcomes(ctx, tx, t); err != nil {
			return err
		}
	}
	if err = recordTradeChange(ctx, tx, previous, &t, changeOrigin{actor: d.Arbiter, action: action}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// Reserve the exact revision before any signed transaction reaches Ark.
func (s *Store) ReserveExpiredReturn(ctx context.Context, t wire.Trade, d market.TradeDetails, p *market.MakerPenalty) (bool, error) {
	d.ExpiryReturn = p
	d.Outcome = "withdrawal"
	market.PutDetails(&t, d)
	return s.advanceExpiredOffer(ctx, t, d.Arbiter, "withdrawing")
}

func (s *Store) PauseSweptOffer(ctx context.Context, t wire.Trade, d market.TradeDetails) error {
	_, err := s.advanceExpiredOffer(ctx, t, d.Arbiter, "paused")
	return err
}

func (s *Store) advanceExpiredOffer(ctx context.Context, t wire.Trade, arbiter string, state wire.TradeState) (bool, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT id FROM arket_v1.trades WHERE id=$1 FOR UPDATE`, t.Id); err != nil {
		return false, err
	}
	if owner, e := jointOwner(ctx, tx, t.Id); e != nil || owner != "" {
		return false, e
	}
	previous := t.State
	err = tx.QueryRow(ctx, `UPDATE arket_v1.trades SET state=$4,details=$3,revision=revision+1
		WHERE id=$1 AND revision=$2 AND `+pendingExpiredOffer+`
		RETURNING revision::text,state,maker,taker`, t.Id, t.Revision, t.Details, state).Scan(&t.Revision, &t.State, &t.Maker, &t.Taker)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err = recordTradeChange(ctx, tx, previous, &t, changeOrigin{actor: arbiter, action: "withdraw"}); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}
