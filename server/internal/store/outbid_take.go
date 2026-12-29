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
	input := plan.Locks[0]
	return s.withApprovedSpend(ctx, t, input, id, "return-finalized:"+id, func(conn *pgxpool.Conn, finalized bool) (bool, bool, error) {
		current, err := savedTakeReturn(ctx, conn, c, input.Txid, plan.Arbiter)
		if err != nil || current == nil || !reflect.DeepEqual(saved, *current) {
			return false, false, err
		}
		return run.resume(finalized, saved.Preparation != nil, func(step returnStep, p *market.PayoutPreparation) error {
			// Only a proven sweep releases this command to the original wallet.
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
				return errors.New("missing approved outbid return")
			}
			return err
		})
	})
}
