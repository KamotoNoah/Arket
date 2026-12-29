package store

import (
	"context"
	"errors"
	"reflect"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Only a confirmed sweep with no pending or observed spend can hand this
// contribution back to the taker for a separately authorized batch.
var ErrAutomaticReturnSwept = errors.New("automatic return requires a wallet batch")

// A maker penalty may advance independently. If its revision or retry date
// changed, resume from the new trade on the next sweep, never overwrite it.
func (s *Store) ResumeAutomaticReturn(ctx context.Context, t wire.Trade, source market.TradeDetails, operation string, run func(finalized bool, retain func(*market.PayoutPreparation) error) (seen, acknowledged bool, err error)) error {
	d, err := market.ReadDetails(t)
	if err != nil || !reflect.DeepEqual(d, source) || t.State != "refunding" || t.Taker == nil ||
		d.EarlyCancellation == nil || !market.ValidKey(operation) {
		return errors.New("missing original automatic return")
	}
	actor := *t.Taker
	leg := d.EarlyCancellation.Returns[actor]
	plan, err := market.EarlyReturnPlan(t, d, actor)
	if err != nil || !leg.Automatic || leg.Batch || leg.Swept || leg.Observed != "" || plan.Locks[0].Role != "taker_bond" {
		return errors.New("missing unspent taker contribution")
	}
	_, err = s.withApprovedSpend(ctx, t, plan.Locks[0], operation, "return-finalized:"+operation, func(conn *pgxpool.Conn, finalized bool) (bool, bool, error) {
		save := func(action string) error {
			before := t.Details
			market.PutDetails(&t, d)
			return pgx.BeginFunc(ctx, conn, func(tx pgx.Tx) error {
				err := tx.QueryRow(ctx, `UPDATE arket_v1.trades SET state=$4,details=$5,revision=revision+1
					WHERE id=$1 AND revision=$2 AND details=$3 AND state='refunding'
					RETURNING revision::text`, t.Id, t.Revision, before, t.State, t.Details).Scan(&t.Revision)
				if err != nil {
					return err
				}
				if d.EarlyCancellation.Returns[actor].Observed != "" {
					if err := applyStandingWindowOutcomes(ctx, tx, t); err != nil {
						return err
					}
				}
				return recordTradeChange(ctx, tx, "refunding", &t, changeOrigin{actor: d.Arbiter, action: action})
			})
		}
		seen, acknowledged, err := run(finalized, func(p *market.PayoutPreparation) error {
			if leg.Preparation != nil || p == nil {
				return errors.New("automatic return preparation changed")
			}
			leg.Preparation = p
			d.EarlyCancellation.Returns[actor] = leg
			return save("prepared")
		})
		if err == ErrAutomaticReturnSwept && !finalized && !acknowledged && !seen && leg.Preparation == plan.Preparation {
			leg.Swept = true
			d.EarlyCancellation.Returns[actor] = leg
			return false, false, save("return_follow_up")
		}
		if err != nil || !seen {
			return false, acknowledged, err
		}
		if leg.Preparation == nil {
			return false, acknowledged, errors.New("automatic return is not prepared")
		}
		market.ObserveEarlyReturn(&t, &d, actor, operation)
		if t.State == "refunding" {
			err = save("contribution_returned")
		} else {
			err = save("review")
		}
		return err == nil, acknowledged, err
	})
	return err
}
