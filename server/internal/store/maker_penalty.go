package store

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"errors"
)

func (s *Store) DueMakerPenalties(ctx context.Context, after string, now int64) ([]string, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id FROM arket_v1.trades WHERE id>$1 AND ((state='refunding' AND (details::jsonb#>>'{earlyCancellation,penalty,at}')::bigint <= $2 AND details::jsonb#>>'{earlyCancellation,penalty,observed}' IS NULL) OR (state='withdrawing' AND details::jsonb->'expiryReturn' IS NOT NULL) OR (state='draft' AND details::jsonb->'rollover' IS NOT NULL) OR
    (state IN ('listed','paused') AND taker IS NULL AND (details::jsonb->>'publicUntil')::bigint BETWEEN 1 AND $2 AND (details::jsonb->>'latestMatchAt')::bigint+(details::jsonb#>>'{directFunding,fundingWindow}')::bigint <= $2)) ORDER BY id LIMIT $3`, after, now, EscrowMonitorPageSize)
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
	return s.saveMakerPenalty(ctx, id, operation, final, observed, nil)
}

// Serialize registration and sweep recovery for the reserved maker bond.
// A monitor must never clear the reservation while another submits it.
func (s *Store) RegisterExpiredReturn(ctx context.Context, id, operation string, register func() (checkpoint string, swept bool, err error)) error {
	return s.saveMakerPenalty(ctx, id, operation, "", false, register)
}

func (s *Store) saveMakerPenalty(ctx context.Context, id, operation, final string, observed bool, register func() (string, bool, error)) error {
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
	audience := []string{t.Maker}
	action := "withdraw"
	if p != nil {
		if t.State != "withdrawing" && t.State != "withdrawn" || t.Taker != nil {
			return errors.New("expiry return changed")
		}
	} else if d.EarlyCancellation == nil || d.EarlyCancellation.Penalty == nil || t.Taker == nil {
		return errors.New("missing timeout claim")
	} else {
		p = d.EarlyCancellation.Penalty
		audience = append(audience, *t.Taker)
		action = "maker_penalty"
	}
	if p.Operation != operation {
		return errors.New("penalty transaction changed")
	}
	if p.Observed || (!observed && p.FinalCheckpoint != "") {
		return nil
	}
	if register != nil {
		if d.ExpiryReturn == nil || t.State != "withdrawing" || d.Outcome != "withdrawal" || d.ReleaseConsent != nil || d.Released != nil {
			return errors.New("expired return reservation changed")
		}
		checkpoint, swept, err := register()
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
	} else if observed {
		p.Observed = true
		if d.ExpiryReturn != nil {
			t.State = "withdrawn"
		} else if d.EarlyCancellation.Returns[*t.Taker].Observed != "" {
			t.State = "refunded"
		}
	} else {
		p.FinalCheckpoint = final
	}
	market.PutDetails(&t, d)
	if err = tx.QueryRow(ctx, `UPDATE arket_v1.trades SET state=$2,details=$3,revision=revision+1 WHERE id=$1 RETURNING revision::text`, id, t.State, t.Details).Scan(&t.Revision); err != nil {
		return err
	}
	if p.Observed && (t.State == "refunded" || t.State == "withdrawn") {
		if err = applyStandingWindowOutcomes(ctx, tx, t); err != nil {
			return err
		}
	}
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(186202)`); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at,actor,action,state) VALUES ('trade_changed',$1,$2,$3,clock_timestamp(),$4,$6,$5)`, id, t.Revision, audience, d.Arbiter, t.State, action); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `SELECT pg_notify('arket_v1_events',array_to_string($1::text[],' '))`, audience); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// Reserve the exact revision before any signed transaction reaches Ark.
func (s *Store) ReserveExpiredReturn(ctx context.Context, t wire.Trade, d market.TradeDetails, p *market.MakerPenalty) (bool, error) {
	d.ExpiryReturn = p
	d.Outcome = "withdrawal"
	market.PutDetails(&t, d)
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `UPDATE arket_v1.trades SET state='withdrawing',details=$3,revision=revision+1 WHERE id=$1 AND revision=$2 AND state IN ('listed','paused') AND taker IS NULL`, t.Id, t.Revision, t.Details)
	if err != nil || tag.RowsAffected() != 1 {
		return false, err
	}
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(186202)`); err != nil {
		return false, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at,actor,action,state) SELECT 'trade_changed',id,revision,ARRAY[maker],clock_timestamp(),$2,'withdraw',state FROM arket_v1.trades WHERE id=$1`, t.Id, d.Arbiter)
	if err != nil {
		return false, err
	}
	audience := t.Maker
	if t.State == "listed" {
		if _, err = tx.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,state) SELECT 'listing_changed',id,revision,'removed' FROM arket_v1.trades WHERE id=$1`, t.Id); err != nil {
			return false, err
		}
		audience = ""
	}
	if _, err = tx.Exec(ctx, `SELECT pg_notify('arket_v1_events',$1)`, audience); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}
