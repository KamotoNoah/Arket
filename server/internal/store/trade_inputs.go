package store

import (
	"context"
	"errors"
	"slices"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

// Recovery can finish pairing while the seller is offline. Reserve the
// publication bond and wallet inputs spent by the signed checkpoints.
func reserveSellerPairing(ctx context.Context, tx pgx.Tx, trade string, next wire.Trade) (bool, error) {
	d, err := market.ReadDetails(next)
	if err != nil {
		return false, err
	}
	if d.Released == nil {
		return false, errors.New("missing seller pairing")
	}
	points := make([]string, 0, len(d.Released.CheckpointTxs))
	for _, encoded := range d.Released.CheckpointTxs {
		cp, err := market.ParsePSBT(encoded)
		if err != nil || len(cp.Inputs) != 1 {
			return false, errors.New("invalid seller input")
		}
		points = append(points, cp.UnsignedTx.TxIn[0].PreviousOutPoint.String())
	}
	op, err := market.ParsePSBT(d.Released.SignedArkTx)
	if err != nil {
		return false, err
	}
	return reserveTradeInputs(ctx, tx, trade, d.Generation, op.UnsignedTx.TxID(), "", points)
}

func reserveBitcoin(ctx context.Context, tx pgx.Tx, trade string, next wire.Trade) (bool, error) {
	d, err := market.ReadDetails(next)
	if err != nil {
		return false, err
	}
	if d.Bitcoin == nil {
		return false, errors.New("missing Bitcoin authorization")
	}
	parent, err := market.ParsePSBT(d.Bitcoin.Parent)
	if err != nil {
		return false, err
	}
	child, err := market.BitcoinTransaction(d.Bitcoin.Child)
	if err != nil {
		return false, err
	}
	if len(child.TxIn) == 0 {
		return false, errors.New("missing Bitcoin fee child input")
	}
	// The child's first input spends the parent's own anchor.
	points := make([]string, 0, len(parent.UnsignedTx.TxIn)+len(child.TxIn)-1)
	for _, input := range parent.UnsignedTx.TxIn {
		points = append(points, input.PreviousOutPoint.String())
	}
	for _, input := range child.TxIn[1:] {
		points = append(points, input.PreviousOutPoint.String())
	}
	return reserveTradeInputs(ctx, tx, trade, d.Generation, d.Bitcoin.Operation, d.Bitcoin.Wallet, points)
}

// Only a confirmed overlap returns false without an error. Use the writer's
// lock order, then read a fresh snapshot after any competing commit.
func reserveTradeInputs(ctx context.Context, tx pgx.Tx, trade, generation, operation, account string, points []string) (bool, error) {
	if len(points) == 0 {
		return false, errors.New("missing trade inputs")
	}
	slices.Sort(points)
	points = slices.Compact(points)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended(point,2)) FROM unnest($1::text[]) point ORDER BY point`, points); err != nil {
		return false, err
	}
	var blocked bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE NOT completed AND
  (input_points && $1::text[] OR $2<>'' AND (account_key=$2 OR key=$2) AND dispatched AND cardinality(input_points)=0))
  OR EXISTS(SELECT 1 FROM arket_v1.trade_bitcoin_inputs WHERE point=ANY($1::text[]))
  OR EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$3 AND command_id IN
    (SELECT 'renewal-sponsor-input:'||point FROM unnest($1::text[]) point))`, points, account, escrowReservationOwner).Scan(&blocked); err != nil {
		return false, err
	}
	if blocked {
		return false, nil
	}
	tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.trade_bitcoin_inputs(point,trade_id,generation,operation_id) SELECT point,$2,$3,$4 FROM unnest($1::text[]) point`, points, trade, generation, operation)
	if err != nil {
		return false, err
	}
	if tag.RowsAffected() != int64(len(points)) {
		return false, errors.New("incomplete trade input reservation")
	}
	return true, nil
}
