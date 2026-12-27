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

func finalizedPairing(operation string) string { return "pairing-finalized:" + operation }

// Every pairing consumes the original maker bond. Fence that input against
// the wallet writer and the operation against retirement or another recovery.
// Never wait behind a live wallet or keep a SQL transaction open across Ark.
func (s *Store) ResumePairing(ctx context.Context, t wire.Trade, d market.TradeDetails, lock market.Lock, monitor bool, observe func(finalized bool, retain func([]byte) error) (seen, acknowledged bool, err error)) (bool, error) {
	if d.Outcome != "pairing" || d.PairingConsent == nil || len(d.Locks) != market.EscrowLockCount || d.Locks[0].Role != "maker_bond" {
		return false, errors.New("missing original pairing input")
	}
	conn, err := s.Pool.Acquire(ctx)
	if err != nil {
		return false, err
	}
	defer conn.Release()
	bond := d.Locks[0].Txid + ":" + strconv.FormatUint(uint64(d.Locks[0].Vout), 10)
	for _, key := range []struct {
		id        string
		namespace int
	}{{bond, 2}, {lock.Txid, 4}} {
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
	// A successful wallet finalization can precede both index updates.
	// Observe its exact output without resubmitting or finalizing again.
	var current, finalized bool
	err = conn.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.trades
		WHERE id=$1 AND revision=$2 AND state='matched' AND details=$3),
		EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE input_points @> ARRAY[$4::text]
			AND operation_id=$5 AND phase='finalize' AND effect_result IS NOT NULL)
		OR EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$6 AND command_id=$7)`,
		t.Id, t.Revision, t.Details, bond, lock.Txid, escrowReservationOwner, finalizedPairing(lock.Txid)).Scan(&current, &finalized)
	if err != nil || !current {
		return false, err
	}
	// Save just the operator signatures before finalization can remove the
	// pending response. The maker already has the complete signed templates.
	// This receipt is evidence for independent verification, never authority
	// to spend or a claim that the transaction was finalized.
	retain := func(proof []byte) error {
		_, err := conn.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result)
			VALUES ($1,$2,$3,200,$4) ON CONFLICT DO NOTHING`,
			escrowReservationOwner, "pairing-proof:"+t.Id+":"+d.PairingConsent.Signature, lock.Txid, proof)
		return err
	}
	seen, acknowledged, err := observe(finalized, retain)
	if acknowledged && !seen {
		// Ark can drop the pending entry before indexing either side of the
		// spend. Keep that success under the input lock for the next sweep
		// and any returning wallet. Only observation can advance the trade.
		receipt, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		defer cancel()
		_, savedErr := conn.Exec(receipt, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result)
			VALUES ($1,$2,$3,200,$4) ON CONFLICT DO NOTHING`,
			escrowReservationOwner, finalizedPairing(lock.Txid), lock.Txid, []byte("{}"))
		return false, errors.Join(err, savedErr)
	}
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
