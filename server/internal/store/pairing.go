package store

import (
	"context"
	"errors"
	"strconv"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

var ErrObservedPairing = errors.New("paired deposit already observed")

// Every pairing consumes the original maker bond. Fence that input against
// the wallet writer and the operation against retirement or another recovery.
// Never wait behind a live wallet or keep a SQL transaction open across Ark.
func (s *Store) ResumePairing(ctx context.Context, t wire.Trade, d market.TradeDetails, lock market.Lock, monitor bool, observe func() (bool, error)) (bool, error) {
	if d.Outcome != "pairing" || len(d.Locks) != market.EscrowLockCount || d.Locks[0].Role != "maker_bond" {
		return false, errors.New("missing original pairing input")
	}
	conn, err := s.Pool.Acquire(ctx)
	if err != nil {
		return false, err
	}
	defer conn.Release()
	bond := d.Locks[0]
	for _, key := range []struct {
		id        string
		namespace int
	}{{bond.Txid + ":" + strconv.FormatUint(uint64(bond.Vout), 10), 2}, {lock.Txid, 4}} {
		var held bool
		if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock(hashtextextended($1,$2))`, key.id, key.namespace).Scan(&held); err != nil {
			_ = conn.Conn().Close(context.Background())
			return false, err
		}
		if !held {
			return false, nil
		}
		defer func() {
			cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if _, err := conn.Exec(cleanup, `SELECT pg_advisory_unlock(hashtextextended($1,$2))`, key.id, key.namespace); err != nil {
				_ = conn.Conn().Close(cleanup)
			}
		}()
	}
	var current bool
	err = conn.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.trades
		WHERE id=$1 AND revision=$2 AND state='matched' AND details=$3)`, t.Id, t.Revision, t.Details).Scan(&current)
	if err != nil || !current {
		return false, err
	}
	seen, err := observe()
	if err != nil || !seen || !monitor {
		// A taker request commits through the ordinary signed command path.
		return seen, err
	}
	// Give a signed completion already queued by the wallet its own receipt.
	// Otherwise publish the observed maker operation once without inventing
	// a participant command, starting the fiat clock or approving a payout.
	tx, err := conn.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	market.RecordPairing(&d, lock)
	market.PutDetails(&t, d)
	err = tx.QueryRow(ctx, `UPDATE arket_v1.trades SET details=$3, revision=revision+1
		WHERE id=$1 AND revision=$2 AND state='matched' AND NOT EXISTS (
			SELECT 1 FROM arket_v1.pending_observations WHERE trade_id=$1 AND revision=$2
			AND operation=$4 AND expires_at>now())
		RETURNING revision::text`, t.Id, t.Revision, t.Details, lock.Txid).Scan(&t.Revision)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err = recordTradeChange(ctx, tx, t.State, &t, changeOrigin{actor: t.Maker, action: "complete"}); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}
