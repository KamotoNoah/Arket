package store

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5/pgxpool"
)

// A losing contribution is not part of the winning trade. Its own command
// retains preparation and observation without advancing the winner's revision.
func (s *Store) ResumeOutbidTake(ctx context.Context, t wire.Trade, c wire.TradeCommand, plan market.TradeDetails, id string, saved TakeReturn, run returnExecution) (bool, error) {
	if !saved.Automatic || saved.Observed || saved.Refresh != nil || saved.Receipt != nil || t.Taker == nil || *t.Taker == c.Actor ||
		c.TradeId != t.Id || len(plan.Locks) != 1 || plan.Locks[0].Role != "taker_bond" || !market.ValidKey(id) {
		return false, errors.New("missing approved outbid take return")
	}
	return s.resumeTakeReturn(ctx, t, c, plan, id, saved, run)
}

func (s *Store) ResumeJointReturn(ctx context.Context, t wire.Trade, c wire.TradeCommand, plan market.TradeDetails, id string, saved TakeReturn, run returnExecution) (bool, error) {
	if t.State != "listed" || t.Taker != nil || t.Id != c.TradeId || t.Revision != c.ExpectedRevision || !saved.Automatic || saved.Observed || len(plan.Locks) != market.EscrowLockCount || plan.Locks[0].Txid != plan.Locks[1].Txid || !market.ValidKey(id) {
		return false, errors.New("missing joint return approval")
	}
	return s.resumeTakeReturn(ctx, t, c, plan, id, saved, run)
}

func (s *Store) resumeTakeReturn(ctx context.Context, t wire.Trade, c wire.TradeCommand, plan market.TradeDetails, id string, saved TakeReturn, run returnExecution) (bool, error) {
	input := plan.Locks[0]
	return s.withApprovedSpend(ctx, t, input, id, "return-finalized:"+id, func(conn *pgxpool.Conn, finalized bool) (bool, bool, error) {
		current, err := savedTakeReturn(ctx, conn, c, input.Txid, plan.Arbiter)
		if err != nil || current == nil || !reflect.DeepEqual(saved, *current) {
			return false, false, err
		}
		return run.resume(finalized, saved.Preparation != nil, func(step returnStep, p *market.PayoutPreparation) error {
			// Only a proven sweep releases this command to the original wallet.
			if step == returnSwept && len(plan.Locks) != 1 {
				return ErrAutomaticReturnSwept
			}
			saved.Automatic = step != returnSwept
			saved.Observed = step == returnObserved
			saved.Preparation = p
			raw, err := json.Marshal(saved)
			if err != nil {
				return err
			}
			tag, err := conn.Exec(ctx, `UPDATE arket_v1.commands SET result=$4 WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=200`,
				plan.Arbiter, "take-return:"+input.Txid, market.TradeDigest(c), raw)
			if err == nil && tag.RowsAffected() != 1 {
				return errors.New("missing automatic return")
			}
			return err
		})
	})
}
