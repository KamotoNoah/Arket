package store

import (
	"arket/server/internal/market"
	"context"
	"errors"
)

func (s *Store) DueMakerPenalties(ctx context.Context, after string, now int64) ([]string, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id FROM arket_v1.trades WHERE state='refunding' AND id>$1 AND (details::jsonb#>>'{earlyCancellation,penalty,at}')::bigint <= $2 AND details::jsonb#>>'{earlyCancellation,penalty,observed}' IS NULL ORDER BY id LIMIT 12`, after, now)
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
	if d.EarlyCancellation == nil || d.EarlyCancellation.Penalty == nil || t.Taker == nil {
		return errors.New("missing timeout claim")
	}
	p := d.EarlyCancellation.Penalty
	if p.Operation != operation {
		return errors.New("penalty transaction changed")
	}
	if p.Observed || (!observed && p.FinalCheckpoint != "") {
		return nil
	}
	if observed {
		p.Observed = true
		if d.EarlyCancellation.Returns[*t.Taker].Observed != "" {
			t.State = "refunded"
		}
	} else {
		p.FinalCheckpoint = final
	}
	market.PutDetails(&t, d)
	if err = tx.QueryRow(ctx, `UPDATE arket_v1.trades SET state=$2,details=$3,revision=revision+1 WHERE id=$1 RETURNING revision::text`, id, t.State, t.Details).Scan(&t.Revision); err != nil {
		return err
	}
	if p.Observed && t.State == "refunded" {
		if err = applyStandingWindowOutcomes(ctx, tx, t); err != nil {
			return err
		}
	}
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(186202)`); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at,actor,action,state) VALUES ('trade_changed',$1,$2,$3,clock_timestamp(),$4,'maker_penalty',$5)`, id, t.Revision, []string{t.Maker, *t.Taker}, d.Arbiter, t.State); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `SELECT pg_notify('arket_v1_events',$1)`, t.Maker+" "+*t.Taker); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
